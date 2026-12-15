import { existsSync } from "node:fs";
import { join } from "node:path";
import { AGENT_HOME, decisionsLockPath, ownedOrContributed, searchScopes, type Config } from "./config";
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

/**
 * Recorded answers kept per repo. Far more than can be answered between two passes: a closed decision the pump still has
 * to look at must find its record here, or its answer would be recorded again.
 */
const MAX_RECORDED = 200;
/** A decision whose repo GitHub no longer shows is given up after this long: enough for a daily digest to show the fault. */
export const REPO_GONE_HOURS = 48;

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
export type IssueFull = { number: number; title: string; body: string; state: string; closedAt?: string | null; url: string; labels: string[]; comments: { author: string; body: string; createdAt: string; mine?: boolean }[] };

const ghIssueView = (repo: string, n: number) => run(["gh", "issue", "view", String(n), "--repo", repo, "--json", "number,title,body,state,closedAt,url,labels,comments"]);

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
 * An issue, or null only when GitHub says the repo has no such number. Any other failed read throws, so an issue that
 * couldn't be read is never taken for a missing one: not one under a decision's `## Blocks` (`decide`), and not a
 * decision that may hold the owner's answer (syncAnswers).
 */
function findIssue(repo: string, n: number): IssueFull | null {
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
    r.decided = [...r.decided.filter((x) => x.number !== d.number), { number: d.number, at, question: d.question, answer: d.answer, urgent: d.urgent }].slice(-MAX_RECORDED);
  });
}

/**
 * Record the owner's answer to a decision issue. `postAnswer` is false when the answer is already an
 * owner comment on the issue (found by the pump), true when it came in through the digest thread. With false, the answer
 * is read from the issue again here: one the owner changed since the pump's look must not be recorded as it was then.
 * Any GitHub call that fails throws and leaves the issue as open or closed as it was, so syncAnswers retries it from the
 * owner's comment on it. Each step leaves alone what an earlier attempt already did. Only a digest answer that can't be
 * posted isn't retried: it isn't on GitHub, so the error says to send it again.
 * A decision the owner closed before its answer was recorded goes through the same steps, except the close.
 */
export function decide(cfg: Config, repo: string, number: number, answer: string, opts: { postAnswer: boolean; via: string }): DecideResult {
  const ref = `${repo}#${number}`;
  if (!answer.trim()) throw new Error("the answer is empty");
  const issue = viewIssue(repo, number) ?? (() => { throw new Error(`can't read ${ref}`); })();
  if (!issue.labels.includes(DECISION_LABEL)) throw new Error(`${ref} is not an ${DECISION_LABEL} issue`);
  const closed = issue.state !== "OPEN";
  const recorded = closed ? recordedAnswer(repo, number) : undefined;
  const current = unrecordedAnswer(issue, cfg.owners[0], recorded);
  if (recorded !== undefined && current === null) throw new Error(`${ref} is already closed (decided earlier?)`);
  if (!opts.postAnswer) {
    if (current === null) throw new Error(`${ref} no longer has an answer from the owner`);
    answer = current;
  }
  const parsed = parseDecision(issue.title, issue.body);
  const full = expandAnswer(answer, parsed.options);
  const date = new Date().toISOString().slice(0, 10);
  const owner = cfg.owners[0];

  // 1. The answer, in the owner's words, on the decision issue. No 🤖: it is the owner's instruction.
  if (opts.postAnswer) {
    try {
      commentChecked(repo, number, `**Decision:** ${full}\n\n_@${owner} answered this ${opts.via} on ${date}._`);
    } catch (e) {
      throw new Error(`${(e as Error).message}. Nothing was recorded, and the pump can't retry an answer that isn't on the issue: run \`agentctl decide ${ref} "<your answer>"\`, or ${closed ? "reopen it and " : ""}comment the answer on ${ref}`);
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
    const v = findIssue(repo, b);
    if (!v) {
      // A typo under "## Blocks": failing on it would keep the decision open forever.
      log(`decision ${ref}: skipped #${b} under "## Blocks": ${repo} has no such issue`);
      continue;
    }
    const note = `${NOTE_START}${number} (${parsed.question}): ${full}`;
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

  // 5. Close it, unless the owner did.
  if (!closed) runOk(["gh", "issue", "close", String(number), "--repo", repo, "--reason", "completed"]);
  log(`decision ${ref} recorded (${opts.via}): ${oneLine(full).slice(0, 120)}`);
  return { ref, question: parsed.question, answer: full, vision: vision?.number, unblocked, note: vision ? undefined : "no open vision issue to record it in" };
}

/** How the note `decide` posts on a blocked issue starts. It goes out through the owner's account without 🤖, as the owner's instruction. */
const NOTE_START = "Owner decision on #";
const NOTE = new RegExp(`^${NOTE_START}(\\d+) \\(`);
/** The decision such a note is about; null for any other comment. */
const notedDecision = (body: string): number | null => {
  const m = body.trim().match(NOTE);
  return m && Number(m[1]);
};

/**
 * Whether a blocked issue already carries `note` as its latest note for decision #number: the owner's last comment
 * starting `Owner decision on #<n> (` has exactly that text. An earlier note with the same text doesn't count, so an
 * answer changed A → B → A is posted again.
 */
export function hasDecisionComment(comments: IssueFull["comments"], owner: string, number: number, note: string): boolean {
  const latest = comments.filter((c) => c.author.toLowerCase() === owner.toLowerCase() && notedDecision(c.body) === number).at(-1);
  return latest?.body.trim() === note.trim();
}

/**
 * Whether decide() posted an owner decision on this issue at or after `since` (ISO): the issue was listed under that
 * decision's `## Blocks`, so its agent:needs-human may be off because the owner answered.
 */
export function releasedSince(comments: IssueFull["comments"], owner: string, since: string): boolean {
  // GitHub's times have whole seconds, so compare in those.
  const from = Math.floor(Date.parse(since) / 1000) * 1000;
  return comments.some((c) => c.author.toLowerCase() === owner.toLowerCase() && notedDecision(c.body) !== null && Date.parse(c.createdAt) >= from);
}

/** Starts an answer `decide` posted on the decision issue itself, for one that came in through the digest thread. */
const RELAYED = /^\*\*Decision:\*\*\s*/;

/**
 * The owner's latest comment that isn't an agent's (🤖) and isn't the note `decide` posts on an issue that another decision
 * blocked: a decision can itself be blocked by one, and that note answers the other question. An answer `decide` relayed
 * from the digest is unwrapped.
 */
export function ownerAnswer(comments: IssueFull["comments"], owner: string): string | null {
  const mine = comments.filter((c) => c.author.toLowerCase() === owner.toLowerCase() && !c.body.trimStart().startsWith("🤖") && notedDecision(c.body) === null);
  const last = mine.at(-1);
  if (!last) return null;
  return last.body.replace(RELAYED, "").replace(/\n+_@[\w-]+ answered this [^\n]*\._\s*$/, "").trim() || null;
}

/** The answer decisions.json holds for a decision; undefined when it has none. */
const recordedAnswer = (repo: string, n: number) => readLog().repos[repo]?.decided.find((d) => d.number === n)?.answer;

/**
 * The owner's answer on a closed decision issue when decisions.json doesn't have it (`recorded` is what it has), else null.
 * With an answer recorded, another one counts only if the owner gave it before the close (an earlier recording failed, and
 * they changed their mind) or `decide` relayed it: a later comment, such as a "thanks", isn't a new answer.
 */
export function unrecordedAnswer(issue: IssueFull, owner: string, recorded: string | undefined): string | null {
  if (recorded === undefined) return ownerAnswer(issue.comments, owner);
  const answer = ownerAnswer(issue.comments.filter((c) => !issue.closedAt || c.createdAt <= issue.closedAt || RELAYED.test(c.body)), owner);
  if (answer === null) return null;
  const same = oneLine(expandAnswer(answer, parseDecision(issue.title, issue.body).options)) === oneLine(recorded);
  return same ? null : answer;
}

/** What syncAnswers talks to on GitHub. Tests swap it out. */
export type SyncAnswersIO = {
  searchOpenIssues: (scope: string, label: string) => IssueRef[];
  /** Null when GitHub says there is no such issue; throws when it can't be read. */
  viewIssue: (repo: string, n: number) => IssueFull | null;
  /** The answer decisions.json holds for this decision, if any. */
  recordedAnswer: (repo: string, n: number) => string | undefined;
  decide: (cfg: Config, repo: string, number: number, answer: string, opts: { postAnswer: boolean; via: string }) => unknown;
  /** pump.log; tests keep it off the live log. */
  log?: (msg: string) => void;
};
const realSyncAnswersIO: SyncAnswersIO = { searchOpenIssues: (o, l) => searchOpenIssues(o, l), viewIssue: findIssue, recordedAnswer, decide, log };

type DecisionState = Pick<State, "decisionSeen" | "decisionFailures">;

/** Whether the last failed attempt on `key` was at least DECISION_RETRY_MINUTES ago. */
function retryDue(failed: { lastAt: string }, now: number): boolean {
  const last = Date.parse(failed.lastAt);
  return !Number.isFinite(last) || now - last >= DECISION_RETRY_MINUTES * 60_000;
}

/**
 * Whether syncAnswers looks at open decision issue `i` on a pass at `now`: when it changed since the last look, or, while
 * recording its answer keeps failing, once DECISION_RETRY_MINUTES have passed since the last attempt (changed or not).
 * The pump asks this too, so a failure waiting for its retry doesn't make every tick search the launch labels again.
 */
export function decisionDue(state: DecisionState, i: Pick<IssueRef, "repo" | "number" | "updatedAt">, now: number): boolean {
  const key = `${i.repo}#${i.number}`;
  const failed = state.decisionFailures?.[key];
  return failed ? retryDue(failed, now) : state.decisionSeen?.[key] !== (i.updatedAt ?? "");
}

/**
 * The decisions open at an earlier look that aren't in `open` now, so the owner may have closed them with an answer:
 * decisionSeen and decisionFailures still name them. `due` says whether syncAnswers looks at one on a pass at `now`: at
 * once, or, when an attempt failed, once its retry is. Not those in excluded repos or repos no longer in scope: they're
 * forgotten without a look.
 */
export function leftDecisions(cfg: Config, state: DecisionState, open: Pick<IssueRef, "repo" | "number">[], now: number): { key: string; repo: string; number: number; due: boolean }[] {
  const listed = new Set(open.map((i) => `${i.repo}#${i.number}`));
  const known = new Set([...Object.keys(state.decisionSeen ?? {}), ...Object.keys(state.decisionFailures ?? {})]);
  return [...known].filter((key) => !listed.has(key)).flatMap((key) => {
    const [repo = "", n] = key.split("#");
    if (!ownedOrContributed(cfg, repo) || isExcluded(cfg, repo)) return [];
    const failed = state.decisionFailures?.[key];
    return [{ key, repo, number: Number(n), due: !failed || retryDue(failed, now) }];
  });
}

/**
 * Pump hook: pick up answers the owner wrote directly on decision issues on GitHub.
 * Only open issues decisionDue says are due are fetched, and, once, each decision that left the open list since the last
 * look (leftDecisions): the owner may have answered it while closing it. A closed one is recorded only if decisions.json
 * doesn't have its answer yet, so one `decide` closed is just forgotten.
 * An issue that can't be read, or whose answer `decide` fails to record, isn't marked seen: the failure goes into
 * state.decisionFailures (shown as the decision-unrecorded fault once it persists) and is retried on a later pass.
 * `open` is every search scope's open decision issues when the caller already searched for them (the pump does, in its one
 * search per pass); without it, this searches itself. Repos taken out of scope with `exclude` are skipped (and forgotten).
 */
export function syncAnswers(cfg: Config, state: State, open?: IssueRef[], io: SyncAnswersIO = realSyncAnswersIO, now = Date.now()): string[] {
  const seen = (state.decisionSeen ??= {});
  const failures = (state.decisionFailures ??= {});
  const say = io.log ?? log;
  open = (open ?? searchScopes(cfg).flatMap((s) => io.searchOpenIssues(s, DECISION_LABEL))).filter((i) => !isExcluded(cfg, i.repo));
  const left = leftDecisions(cfg, state, open, now);
  const recorded: string[] = [];
  /** `updatedAt` is the open list's; undefined for a decision that left it. */
  const look = (key: string, repo: string, number: number, updatedAt?: string) => {
    try {
      const full = io.viewIssue(repo, number);
      const isOpen = full?.state === "OPEN";
      let answer: string | null = null;
      if (isOpen) {
        // Open but not listed (the search lags, or it lost its label): it's looked at when the search lists it.
        if (updatedAt !== undefined) answer = ownerAnswer(full!.comments, cfg.owners[0]);
      } else if (full?.labels.includes(DECISION_LABEL)) {
        const known = io.recordedAnswer(repo, number);
        answer = unrecordedAnswer(full, cfg.owners[0], known);
        if (answer === null && known === undefined) say(`decision ${key}: closed without an answer from the owner, so nothing is recorded`);
      }
      if (answer !== null) {
        io.decide(cfg, repo, number, answer, { postAnswer: false, via: "on GitHub" });
        recorded.push(key);
      }
      delete failures[key];
      if (isOpen && updatedAt !== undefined) seen[key] = updatedAt;
      else delete seen[key];
    } catch (e) {
      const goneSince = failures[key]?.repoGoneSince ?? new Date(now).toISOString();
      trackDecisionFailure(state, key, e, now);
      // GitHub says the same for a deleted repo and one this login can't read for now, so keep trying for a while. A
      // deleted one has nowhere to record the answer, and its fault would stay forever.
      if (updatedAt === undefined && tickErrorText(e).includes("Could not resolve to a Repository")) {
        failures[key]!.repoGoneSince = goneSince;
        if (now - Date.parse(goneSince) >= REPO_GONE_HOURS * 3_600_000) {
          delete failures[key];
          say(`decision ${key}: given up after ${REPO_GONE_HOURS} h, its repo is deleted or this login can't read it`);
          return;
        }
      }
      say(`decision ${key}: ${tickErrorText(e)} (retrying in ${DECISION_RETRY_MINUTES} min)`);
    }
  };
  // Those that left first: the open ones' answers could otherwise push a record they're checked against out of decisions.json.
  for (const d of left) if (d.due) look(d.key, d.repo, d.number);
  for (const i of open) if (decisionDue(state, i, now)) look(`${i.repo}#${i.number}`, i.repo, i.number, i.updatedAt ?? "");
  // What left the open list was looked at just now (or is a failure, kept for its retry), or is out of scope.
  const live = new Set(open.map((i) => `${i.repo}#${i.number}`));
  const inScope = new Set(left.map((d) => d.key));
  for (const k of Object.keys(seen)) if (!live.has(k)) delete seen[k];
  for (const k of Object.keys(failures)) if (!live.has(k) && !inScope.has(k)) delete failures[k];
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
