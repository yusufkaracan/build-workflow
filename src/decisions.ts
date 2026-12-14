import { existsSync } from "node:fs";
import { join } from "node:path";
import { AGENT_HOME, decisionsLockPath, searchScopes, type Config } from "./config";
import { DECISION_RETRY_MINUTES, tickErrorText, trackDecisionFailure } from "./faults";
import { commentChecked, editLabels, searchOpenIssues, type IssueRef } from "./github";
import { log, run, runOk } from "./sh";
import { readJson, updateJson, writeJson, type State } from "./store";

/**
 * Owner decisions. Agents that need the owner to decide something file one `agent:decision` issue
 * per question. The digest asks them, and `agentctl decide` (or the owner's own comment on the issue)
 * records the answer: on the issue, in the vision issue's "Owner decisions" section, and on any
 * issue the decision was blocking.
 */

export const DECISION_LABEL = "agent:decision";
// Resolved on each use so tests can point AGENT_HOME at a scratch folder.
const home = () => process.env.AGENT_HOME ?? AGENT_HOME;
const INDEX = () => join(home(), "decisions-index.json");
/** Answers recorded per repo. Kept out of state.json, which a running tick may be holding and rewriting. */
const LOG = () => join(home(), "decisions.json");
const DECIDED_HEADING = "## Owner decisions";
const DECIDED_EMPTY = "_(none yet: answers you give to `agent:decision` issues are recorded here)_";

export type DecisionBody = { question: string; options: string[]; recommendation: string; blocks: number[] };
export type Decision = IssueRef & DecisionBody & { urgent: boolean };
/** handledAt: a plan job acted on it (filed work, did it, or recorded that nothing is needed). */
export type Recorded = { number: number; at: string; question: string; answer: string; urgent?: boolean; handledAt?: string; handledBy?: string; turns?: number };
type DecisionLog = { repos: Record<string, { decidedAt: string; decided: Recorded[] }> };

const EMPTY_LOG: DecisionLog = { repos: {} };
const readLog = () => readJson<DecisionLog>(LOG(), { repos: {} });
/**
 * Change decisions.json under its lock: a tick recording an owner answer and a plan job's finish settling decisions run
 * in different processes, and without it the later write would drop the earlier one's change. Readers stay lock-free.
 * `mutate` may run more than once (see updateJson), and must do no network I/O.
 */
const updateLog = (mutate: (dl: DecisionLog) => void) =>
  updateJson<DecisionLog>(LOG(), decisionsLockPath(), EMPTY_LOG, (dl) => {
    dl.repos ??= {};
    mutate(dl);
  });

/** A plan turn that leaves a decision unhandled this many times stops getting priority for it. */
export const MAX_DECISION_TURNS = 3;
const isPending = (d: Recorded) => !d.handledAt && (d.turns ?? 0) < MAX_DECISION_TURNS;

/** Answered decisions no plan job has acted on yet, per repo. */
export function pendingDecisions(repo?: string): Record<string, Recorded[]> {
  const out: Record<string, Recorded[]> = {};
  for (const [slug, v] of Object.entries(readLog().repos)) {
    if (repo && slug !== repo) continue;
    const p = v.decided.filter(isPending);
    if (p.length) out[slug] = p;
  }
  return out;
}

export const pendingCounts = () => Object.fromEntries(Object.entries(pendingDecisions()).map(([k, v]) => [k, v.length]));
/** Repos with a pending answer to an urgent decision: they go first. */
export const urgentPending = () => new Set(Object.entries(pendingDecisions()).filter(([, v]) => v.some((d) => d.urgent)).map(([k]) => k));

/** The pending decisions for a plan job's brief. */
export function describePending(repo: string): string {
  const p = pendingDecisions(repo)[repo] ?? [];
  if (!p.length) return "none";
  return p.map((d) => `- #${d.number} (answered ${d.at.slice(0, 10)}): ${oneLine(d.question)}\n  → **${oneLine(d.answer)}**`).join("\n");
}

/**
 * Called when a plan job finishes: mark the decisions it acted on as handled, and count a turn
 * against the ones it left, so a decision that can't be acted on doesn't hold priority forever.
 * `briefedAt` is when the job got its brief (job.startedAt): an answer recorded after it (a retried `decide` that
 * carried the owner's changed answer) wasn't in the brief, so it's neither settled nor counted, and stays pending.
 */
export function settleDecisions(repo: string, handled: number[], by: string, briefedAt?: string): { handled: number[]; left: number[] } {
  if (!readLog().repos[repo]) return { handled: [], left: [] };
  let done: number[] = [];
  let left: number[] = [];
  updateLog((dl) => {
    // Reset on each run: it runs again on a fresh copy if the lock was lost.
    done = [];
    left = [];
    const r = dl.repos[repo];
    if (!r) return;
    const now = new Date().toISOString();
    for (const d of r.decided) {
      if (!isPending(d) || (briefedAt && d.at > briefedAt)) continue;
      if (handled.includes(d.number)) {
        Object.assign(d, { handledAt: now, handledBy: by });
        done.push(d.number);
      } else {
        d.turns = (d.turns ?? 0) + 1;
        left.push(d.number);
      }
    }
  });
  return { handled: done, left };
}

/** Split markdown into "## " sections; the text before the first heading is keyed "". */
function sections(body: string): Map<string, string> {
  const out = new Map<string, string>();
  let name = "";
  let buf: string[] = [];
  for (const line of body.replace(/\r\n/g, "\n").split("\n")) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      out.set(name, buf.join("\n").trim());
      name = m[1].toLowerCase();
      buf = [];
    } else buf.push(line);
  }
  out.set(name, buf.join("\n").trim());
  return out;
}

const listItems = (text: string) =>
  text.split("\n").filter((l) => /^\s*([-*]|\d+[.)])\s+/.test(l)).map((l) => l.replace(/^\s*([-*]|\d+[.)])\s+/, "").trim());

/** Strip a leading "**A:**", "A)", "A." or "Option A:" so options can be relettered by position. */
const stripLetter = (o: string) => o.replace(/^(\*\*)?(option\s+)?[A-Z][:.)](\*\*)?\s+/i, "").trim();

export const letter = (i: number) => String.fromCharCode(65 + i);

export function cleanTitle(title: string): string {
  return title.replace(/^❓\s*/u, "").replace(/^\[urgent\]\s*/i, "").trim();
}

export function parseDecision(title: string, body: string): DecisionBody {
  const s = sections(body);
  const question = (s.get("question") ?? "").split("\n").join(" ").trim() || cleanTitle(title);
  const options = listItems(s.get("options") ?? "").map(stripLetter).filter(Boolean);
  const recommendation = (s.get("recommendation") ?? "").split("\n").join(" ").trim();
  const blocks = [...(s.get("blocks") ?? "").matchAll(/(?<![\w/])#(\d+)(?!\d)/g)].map((m) => Number(m[1]));
  return { question, options, recommendation, blocks };
}

/**
 * Turn a reply like "B" or "b, but only on the PDF" into "B: <option text> — but only on the PDF",
 * so the recorded decision reads on its own. Anything else is kept as written.
 */
export function expandAnswer(answer: string, options: string[]): string {
  const a = answer.trim();
  const m = a.match(/^(?:option\s+)?([A-Z])(?:$|\s*[:.),]\s*|\s+[—–-]\s+)([\s\S]*)$/i);
  if (!m) return a;
  const i = m[1].toUpperCase().charCodeAt(0) - 65;
  if (i < 0 || i >= options.length) return a;
  const rest = m[2].trim();
  if (rest.startsWith(options[i])) return a; // already expanded
  return `${letter(i)}: ${options[i]}${rest ? ` — ${rest}` : ""}`;
}

const oneLine = (s: string) => s.replace(/\s*\n+\s*/g, " / ").trim();
const mentions = (line: string, n: number) => new RegExp(`(?<![\\w/])#${n}(?!\\d)|/issues/${n}(?!\\d)`).test(line);

/**
 * Record a decision in the vision issue body:
 *  - append it to "## Owner decisions" (created right after "## Owner directives" if missing),
 *  - drop the "Needs the owner" lines that pointed at the decision issue,
 *  - add a dated Log line.
 * Idempotent: a decision already recorded for #n is left alone, unless `replace` is set (by `decide`) and its recorded
 * answer differs: then that entry is rewritten and logged again, so a retry carrying the owner's changed answer doesn't
 * leave the first one in the vision.
 */
export function recordInVision(body: string, d: { number: number; question: string; answer: string; date: string }, opts: { replace?: boolean } = {}): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const heading = (i: number) => /^##\s+/.test(lines[i]);
  const find = (name: string) => lines.findIndex((l) => l.trim().toLowerCase() === name.toLowerCase());
  const end = (start: number) => {
    let i = start + 1;
    while (i < lines.length && !heading(i)) i++;
    return i;
  };
  const entry = `- **${d.date} — you decided (#${d.number}):** ${oneLine(d.question)} → **${oneLine(d.answer)}**`;

  let at = find(DECIDED_HEADING);
  if (at >= 0 && lines.slice(at + 1, end(at)).some((l) => mentions(l, d.number))) {
    const own = lines.findIndex((l, i) => i > at && i < end(at) && l.includes(`you decided (#${d.number}):**`));
    if (!opts.replace || own < 0 || lines[own].endsWith(`→ **${oneLine(d.answer)}**`)) return body;
    lines[own] = entry;
  } else {
    if (at < 0) {
      const dir = find("## Owner directives");
      const log = find("## Log");
      const pos = dir >= 0 ? end(dir) : log >= 0 ? log : lines.length;
      lines.splice(pos, 0, ...(pos > 0 && lines[pos - 1].trim() ? [""] : []), DECIDED_HEADING, "");
      at = find(DECIDED_HEADING);
    }
    // Drop the placeholder, then append after the section's last non-blank line.
    for (let i = end(at) - 1; i > at; i--) if (lines[i].trim() === DECIDED_EMPTY) lines.splice(i, 1);
    let last = end(at) - 1;
    while (last > at && !lines[last].trim()) last--;
    lines.splice(last + 1, 0, ...(last === at ? [""] : []), entry);
  }

  const needs = find("## Needs the owner");
  if (needs >= 0) {
    for (let i = end(needs) - 1; i > needs; i--) if (mentions(lines[i], d.number)) lines.splice(i, 1);
  }
  const log = find("## Log");
  if (log >= 0) {
    let l = end(log) - 1;
    while (l > log && !lines[l].trim()) l--;
    lines.splice(l + 1, 0, ...(l === log ? [""] : []), `- ${d.date}: you decided #${d.number}: ${oneLine(d.answer).slice(0, 160)}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- GitHub side

/** A comment's `mine`: posted by the account `gh` is logged in as, which the pipeline posts through. */
export type IssueFull = { number: number; title: string; body: string; state: string; url: string; labels: string[]; comments: { author: string; body: string; createdAt: string; mine?: boolean }[] };

const ghIssueView = (repo: string, n: number) => run(["gh", "issue", "view", String(n), "--repo", repo, "--json", "number,title,body,state,url,labels,comments"]);

function parseIssue(stdout: string): IssueFull {
  const j = JSON.parse(stdout);
  return {
    ...j,
    labels: j.labels.map((l: any) => l.name),
    comments: (j.comments ?? []).map((c: any) => ({ author: c.author?.login ?? "", body: c.body ?? "", createdAt: c.createdAt, mine: c.viewerDidAuthor === true })),
  };
}

export function viewIssue(repo: string, n: number): IssueFull | null {
  const r = ghIssueView(repo, n);
  return r.code === 0 ? parseIssue(r.stdout) : null;
}

/**
 * An issue listed under a decision's `## Blocks`: null only when GitHub says the repo has no such number. Any other
 * failed read throws, so `decide` never takes an issue it couldn't read as one with nothing to unblock.
 */
function viewBlocked(repo: string, n: number): IssueFull | null {
  const r = ghIssueView(repo, n);
  if (r.code === 0) return parseIssue(r.stdout);
  if (r.stderr.includes(`Could not resolve to an issue or pull request with the number of ${n}`)) return null;
  throw new Error(`can't read ${repo}#${n}: ${(r.stderr || r.stdout).trim().split("\n")[0] || `gh exited ${r.code}`}`);
}

/** The repo's open vision issue; null when it has none. Throws when GitHub can't be read. */
function visionIssue(repo: string): { number: number; body: string } | null {
  const list = JSON.parse(runOk(["gh", "issue", "list", "--repo", repo, "--label", "agent:vision", "--state", "open", "--json", "number,body", "--limit", "5"])) as { number: number; body: string }[];
  return list.sort((a, b) => a.number - b.number)[0] ?? null;
}

function setBody(repo: string, n: number, body: string) {
  runOk(["gh", "issue", "edit", String(n), "--repo", repo, "--body-file", "-"], { input: body });
}

/** Repos taken out of scope with `exclude`: their decisions are neither asked nor acted on. */
export const isExcluded = (cfg: Pick<Config, "exclude">, repo: string) => cfg.exclude.some((x) => x.toLowerCase() === repo.toLowerCase());

export function openDecisions(cfg: Config): Decision[] {
  return toDecisions(cfg, searchScopes(cfg).flatMap((s) => searchOpenIssues(s, DECISION_LABEL, true)));
}

const isUrgent = (title: string) => /^❓?\s*\[urgent\]/iu.test(title);

/** Open agent:decision issues (with bodies) → in-scope decisions, parsed and in digest order. */
export function toDecisions(cfg: Config, issues: IssueRef[]): Decision[] {
  return sortDecisions(issues.filter((i) => !isExcluded(cfg, i.repo)).map((i) => ({ ...i, ...parseDecision(i.title, i.body ?? ""), urgent: isUrgent(i.title) })));
}

/** Repos with an urgent decision first, then by name; within a repo, urgent first, then oldest first. */
export function sortDecisions(list: Decision[]): Decision[] {
  const urgentRepo = new Set(list.filter((d) => d.urgent).map((d) => d.repo));
  return [...list].sort((a, b) =>
    Number(urgentRepo.has(b.repo)) - Number(urgentRepo.has(a.repo)) || a.repo.localeCompare(b.repo) ||
    Number(b.urgent) - Number(a.urgent) || a.createdAt.localeCompare(b.createdAt));
}

/** The numbering the last digest showed, so "3: B" in a reply maps to the right issue. */
export function saveIndex(decisions: Decision[]) {
  writeJson(INDEX(), { at: new Date().toISOString(), refs: decisions.map((d) => `${d.repo}#${d.number}`) });
}

export function resolveRef(cfg: Config, ref: string, knownRepos: string[]): { repo: string; number: number } {
  const r = ref.trim().replace(/^D/i, "");
  if (/^\d+$/.test(r)) {
    if (!existsSync(INDEX())) throw new Error(`no digest numbering yet; use repo#number instead of ${ref}`);
    const idx = readJson<{ refs: string[] }>(INDEX(), { refs: [] });
    const hit = idx.refs[Number(r) - 1];
    if (!hit) throw new Error(`the last digest has no decision ${ref} (it listed ${idx.refs.length})`);
    const [repo, n] = hit.split("#");
    return { repo, number: Number(n) };
  }
  const m = ref.trim().match(/^(?:https:\/\/github\.com\/)?([\w.-]+\/)?([\w.-]+)(?:#|\/issues\/)(\d+)$/);
  if (!m) throw new Error(`can't read decision ref ${JSON.stringify(ref)}: use a digest number, repo#n or owner/repo#n`);
  const name = m[2].toLowerCase();
  const owner = m[1]?.slice(0, -1).toLowerCase();
  const repo = knownRepos.find((s) => {
    const [o, n] = s.toLowerCase().split("/");
    return n === name && (!owner || o === owner);
  }) ?? (owner ? `${m[1]}${m[2]}` : `${cfg.owners[0]}/${m[2]}`);
  return { repo, number: Number(m[3]) };
}

export type DecideResult = { ref: string; question: string; answer: string; vision?: number; unblocked: number[]; note?: string };

/**
 * decide() step 4: add the answer to decisions.json, or replace a different earlier answer to the same decision. The
 * same answer again (a retry) keeps the entry as it is, a plan turn's handledAt included, and takes no lock and writes
 * nothing, so a retry whose answer is already recorded goes straight on to close the issue. Exported for tests.
 */
export function recordAnswer(repo: string, d: Pick<Recorded, "number" | "question" | "answer" | "urgent">) {
  const same = (dl: DecisionLog) => dl.repos[repo]?.decided.find((x) => x.number === d.number)?.answer === d.answer;
  if (same(readLog())) return;
  updateLog((dl) => {
    const at = new Date().toISOString();
    if (same(dl)) return;
    const r = (dl.repos[repo] ??= { decidedAt: at, decided: [] });
    r.decidedAt = at;
    r.decided = [...r.decided.filter((x) => x.number !== d.number), { number: d.number, at, question: d.question, answer: d.answer, urgent: d.urgent }].slice(-30);
  });
}

/**
 * Record the owner's answer to a decision issue. `postAnswer` is false when the answer is already an
 * owner comment on the issue (found by the pump), true when it came in through the digest thread.
 * Any GitHub call that fails throws before the close, so the decision stays open and syncAnswers retries it from the
 * owner's comment on it. Each step leaves alone what an earlier attempt already did. Only a digest answer that can't be
 * posted isn't retried: it isn't on GitHub, so the error says to send it again.
 */
export function decide(cfg: Config, repo: string, number: number, answer: string, opts: { postAnswer: boolean; via: string }): DecideResult {
  const ref = `${repo}#${number}`;
  if (!answer.trim()) throw new Error("the answer is empty");
  const issue = viewIssue(repo, number) ?? (() => { throw new Error(`can't read ${ref}`); })();
  if (!issue.labels.includes(DECISION_LABEL)) throw new Error(`${ref} is not an ${DECISION_LABEL} issue`);
  if (issue.state !== "OPEN") throw new Error(`${ref} is already closed (decided earlier?)`);
  const parsed = parseDecision(issue.title, issue.body);
  const full = expandAnswer(answer, parsed.options);
  const date = new Date().toISOString().slice(0, 10);
  const owner = cfg.owners[0];

  // 1. The answer, in the owner's words, on the decision issue. No 🤖: it is the owner's instruction.
  if (opts.postAnswer) {
    try {
      commentChecked(repo, number, `**Decision:** ${full}\n\n_@${owner} answered this ${opts.via} on ${date}._`);
    } catch (e) {
      throw new Error(`${(e as Error).message}. Nothing was recorded, and the pump can't retry an answer that isn't on the issue: run \`agentctl decide ${ref} "<your answer>"\`, or comment the answer on ${ref}`);
    }
  }

  // 2. The vision issue, so every future plan turn treats it as binding.
  const vision = visionIssue(repo);
  if (vision) {
    const next = recordInVision(vision.body, { number, question: parsed.question, answer: full, date }, { replace: true });
    if (next !== vision.body) setBody(repo, vision.number, next);
  }

  // 3. Unblock what was waiting on this, unless another open decision still blocks it.
  //    A retry after a later step failed finds the note it already posted, and doesn't post it again; a retry with a
  //    changed answer posts the new one, so the blocked issue's latest note for this decision is always the answer.
  //    Every issue is read and gets its note before any label goes: if one of them fails, none was released yet, so the
  //    retry can't remove an agent:needs-human that a job on a released issue put back meanwhile.
  const waiting: number[] = [];
  for (const b of new Set(parsed.blocks)) {
    const v = viewBlocked(repo, b);
    if (!v) {
      // A typo under "## Blocks": failing on it would keep the decision open forever.
      log(`decision ${ref}: skipped #${b} under "## Blocks": ${repo} has no such issue`);
      continue;
    }
    const note = `Owner decision on #${number} (${parsed.question}): ${full}`;
    if (!hasDecisionComment(v.comments, owner, number, note)) commentChecked(repo, b, note);
    if (v.state === "OPEN" && v.labels.includes("agent:needs-human")) waiting.push(b);
  }
  // Searched right before the labels go, so a decision filed while the notes were posted still counts.
  const others = openDecisions(cfg).filter((d) => d.repo.toLowerCase() === repo.toLowerCase() && d.number !== number);
  const unblocked = waiting.filter((b) => !others.some((d) => d.blocks.includes(b)));
  for (const b of unblocked) editLabels(repo, b, [], ["agent:needs-human"]);

  // 4. Give the repo the next improvement turn so the planner acts on the answer. Before the close, so a closed decision
  //    always has its record; a retry after the close failed keeps the entry (and a plan turn's handledAt) when the
  //    answer is the same, and replaces it when the owner changed it.
  //    Only this read-modify-write runs under the decisions.json lock: no GitHub call does.
  recordAnswer(repo, { number, question: parsed.question, answer: full, urgent: isUrgent(issue.title) || undefined });

  // 5. Close it.
  runOk(["gh", "issue", "close", String(number), "--repo", repo, "--reason", "completed"]);
  log(`decision ${ref} recorded (${opts.via}): ${oneLine(full).slice(0, 120)}`);
  return { ref, question: parsed.question, answer: full, vision: vision?.number, unblocked, note: vision ? undefined : "no open vision issue to record it in" };
}

/**
 * Whether a blocked issue already carries `note` as its latest note for decision #number: the owner's last comment
 * starting `Owner decision on #<n> (` has exactly that text. An earlier note with the same text doesn't count, so an
 * answer changed A → B → A is posted again.
 */
export function hasDecisionComment(comments: IssueFull["comments"], owner: string, number: number, note: string): boolean {
  const prefix = `Owner decision on #${number} (`;
  const latest = comments.filter((c) => c.author.toLowerCase() === owner.toLowerCase() && c.body.trim().startsWith(prefix)).at(-1);
  return latest?.body.trim() === note.trim();
}

/**
 * Whether decide() posted an owner decision on this issue at or after `since` (ISO): the issue was listed under that
 * decision's `## Blocks`, so its agent:needs-human may be off because the owner answered.
 */
export function releasedSince(comments: IssueFull["comments"], owner: string, since: string): boolean {
  // GitHub's times have whole seconds, so compare in those.
  const from = Math.floor(Date.parse(since) / 1000) * 1000;
  return comments.some((c) => c.author.toLowerCase() === owner.toLowerCase() && /^Owner decision on #\d+ \(/.test(c.body.trim()) && Date.parse(c.createdAt) >= from);
}

/** The owner's latest comment that isn't an agent's (🤖) and isn't a reply relayed by `decide`. */
export function ownerAnswer(comments: IssueFull["comments"], owner: string): string | null {
  const mine = comments.filter((c) => c.author.toLowerCase() === owner.toLowerCase() && !c.body.trimStart().startsWith("🤖"));
  const last = mine.at(-1);
  if (!last) return null;
  return last.body.replace(/^\*\*Decision:\*\*\s*/, "").replace(/\n+_@[\w-]+ answered this [\s\S]*$/, "").trim() || null;
}

/** What syncAnswers talks to on GitHub. Tests swap it out. */
export type SyncAnswersIO = {
  searchOpenIssues: (scope: string, label: string) => IssueRef[];
  viewIssue: (repo: string, n: number) => IssueFull | null;
  decide: (cfg: Config, repo: string, number: number, answer: string, opts: { postAnswer: boolean; via: string }) => unknown;
  /** pump.log; tests keep it off the live log. */
  log?: (msg: string) => void;
};
const realSyncAnswersIO: SyncAnswersIO = { searchOpenIssues: (o, l) => searchOpenIssues(o, l), viewIssue, decide, log };

/**
 * Whether syncAnswers looks at open decision issue `i` on a pass at `now`: when it changed since the last look, or, while
 * recording its answer keeps failing, once DECISION_RETRY_MINUTES have passed since the last attempt (changed or not).
 * The pump asks this too, so a failure waiting for its retry doesn't make every tick search the launch labels again.
 */
export function decisionDue(state: Pick<State, "decisionSeen" | "decisionFailures">, i: Pick<IssueRef, "repo" | "number" | "updatedAt">, now: number): boolean {
  const key = `${i.repo}#${i.number}`;
  const failed = state.decisionFailures?.[key];
  if (failed) {
    const last = Date.parse(failed.lastAt);
    return !Number.isFinite(last) || now - last >= DECISION_RETRY_MINUTES * 60_000;
  }
  return state.decisionSeen?.[key] !== (i.updatedAt ?? "");
}

/**
 * Pump hook: pick up answers the owner wrote directly on decision issues on GitHub.
 * Only issues decisionDue says are due are fetched. An issue that can't be read, or whose answer `decide` fails to record,
 * isn't marked seen: the failure goes into state.decisionFailures (shown as the decision-unrecorded fault once it
 * persists) and is retried on a later pass.
 * `open` is every search scope's open decision issues when the caller already searched for them (the pump does, in its one
 * search per pass); without it, this searches itself. Repos taken out of scope with `exclude` are skipped (and forgotten).
 */
export function syncAnswers(cfg: Config, state: State, open?: IssueRef[], io: SyncAnswersIO = realSyncAnswersIO, now = Date.now()): string[] {
  const seen = (state.decisionSeen ??= {});
  const failures = (state.decisionFailures ??= {});
  open = (open ?? searchScopes(cfg).flatMap((s) => io.searchOpenIssues(s, DECISION_LABEL))).filter((i) => !isExcluded(cfg, i.repo));
  const recorded: string[] = [];
  const fail = (key: string, e: unknown) => {
    trackDecisionFailure(state, key, e, now);
    (io.log ?? log)(`decision ${key}: ${tickErrorText(e)} (retrying in ${DECISION_RETRY_MINUTES} min)`);
  };
  for (const i of open) {
    const key = `${i.repo}#${i.number}`;
    if (!decisionDue(state, i, now)) continue;
    const full = io.viewIssue(i.repo, i.number);
    if (!full) {
      fail(key, new Error(`can't read ${key}`));
      continue;
    }
    if (full.state !== "OPEN") {
      // Search lags behind a close we just made (or the owner's own close): nothing is left to record.
      delete failures[key];
      continue;
    }
    const answer = ownerAnswer(full.comments, cfg.owners[0]);
    if (answer) {
      try {
        io.decide(cfg, i.repo, i.number, answer, { postAnswer: false, via: "on GitHub" });
        recorded.push(key);
      } catch (e) {
        fail(key, e);
        continue;
      }
    }
    delete failures[key];
    seen[key] = i.updatedAt ?? "";
  }
  const live = new Set(open.map((i) => `${i.repo}#${i.number}`));
  for (const k of Object.keys(seen)) if (!live.has(k)) delete seen[k];
  for (const k of Object.keys(failures)) if (!live.has(k)) delete failures[k];
  if (!Object.keys(failures).length) delete state.decisionFailures;
  return recorded;
}

/**
 * After a job rewrote the vision issue, put back any recent decision it dropped, or the stale answer it wrote back for
 * one (a worker may have read the body before `decide` appended or replaced it). The decision log is the record.
 * Throws when the vision issue can't be read or written; finish() logs it.
 */
export function reconcileVision(repo: string, sinceMs = 7 * 86_400_000) {
  const recent = (readLog().repos[repo]?.decided ?? []).filter((d) => Date.now() - Date.parse(d.at) < sinceMs);
  if (!recent.length) return;
  const vision = visionIssue(repo);
  if (!vision) return;
  let body = vision.body;
  for (const d of recent) body = recordInVision(body, { number: d.number, question: d.question, answer: d.answer, date: d.at.slice(0, 10) }, { replace: true });
  if (body !== vision.body) {
    setBody(repo, vision.number, body);
    log(`vision ${repo}#${vision.number}: restored decisions a job had dropped`);
  }
}

// ---------------------------------------------------------------- digest

/** Keep the digest readable: the full option text is on the issue. */
export function clip(text: string, max = 160): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > max / 2 ? cut.lastIndexOf(" ") : cut.length).replace(/[\s,.;:—–-]+$/, "")}…`;
}

/**
 * The digest's decision section. Urgent decisions and the first `detailed` others are shown with every
 * option; the rest get one line each (short options), so a long backlog stays readable.
 */
export function renderDecisions(decisions: Decision[], detailed = 10): string[] {
  const out: string[] = [`## ❓ Decisions for you (${decisions.length})`];
  if (!decisions.length) return [...out, "- nothing to decide", ""];
  out.push("> Reply in this thread to answer, one per line, e.g. `3: B` or `3: B, but only on the PDF` or `resume#7: remove it`. Your answer goes on the issue and into the repo's vision issue as your decision, and agents act on it. Commenting on the issue on GitHub works too.", "");
  let shown = 0;
  let repo = "";
  decisions.forEach((d, i) => {
    if (d.repo !== repo) {
      repo = d.repo;
      out.push(`**${repo.split("/")[1]}**`);
    }
    const head = `${i + 1}. ${d.urgent ? "🔥 " : ""}**${d.question}** ([#${d.number}](${d.url}))`;
    if (d.urgent || shown < detailed) {
      if (!d.urgent) shown++;
      out.push(head);
      d.options.forEach((o, j) => out.push(`   - ${letter(j)}: ${clip(o)}`));
      if (d.recommendation) out.push(`   - _Agent suggests:_ ${clip(d.recommendation, 200)}`);
      return;
    }
    const pick = d.recommendation.match(/^\**([A-Z])\b/)?.[1];
    const opts = d.options.map((o, j) => `${letter(j)}: ${clip(o, 50)}`).join(" · ");
    out.push(`${head}${opts ? ` — ${opts}` : ""}${pick ? ` _(suggests ${pick})_` : ""}`);
  });
  out.push("");
  return out;
}

/** Which agent:needs-human issues are waiting on an open decision, keyed "owner/repo#n". */
export function blockedByDecisions(decisions: Decision[]): Map<string, number[]> {
  const m = new Map<string, number[]>();
  for (const d of decisions) for (const b of d.blocks) {
    const k = `${d.repo.toLowerCase()}#${b}`;
    m.set(k, [...(m.get(k) ?? []), d.number]);
  }
  return m;
}
