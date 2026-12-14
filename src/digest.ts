import { existsSync } from "node:fs";
import { PATHS, searchScopes, type Config } from "./config";
import { localHolds, ownerAttention, type Attention } from "./attention";
import { DIGEST_OVERDUE_HOURS, faultsFrom, firstErrorLine, lastDigestAt, tickErrorText, type PipelineFault } from "./faults";
import { isExcluded, openDecisions, pendingDecisions, renderDecisions, saveIndex, type Decision } from "./decisions";
import { openUmbrella, searchOpenIssuesByLabels, taskPr, type IssueRef } from "./github";
import { readCiBlocked, recentCiBlocked } from "./prwait";
import { freshRepoStates } from "./localsync";
import { describeProjection, fetchQuota, projectWeek, type QuotaView } from "./quota";
import { log } from "./sh";
import { ACTIVE, activeWebhookError, describeWebhookError, listJobs, loadState, readJson, updateState, type Job, type State, type WebhookError } from "./store";
import { readWebhook } from "./pump";
import { t3PruneLine } from "./t3prune";

const ICON: Record<string, string> = { done: "✅", blocked: "⛔", failed: "❌", stalled: "💤", running: "🏃", launched: "🚀" };

/** The digest's top banner while the worker webhook refuses launches (activeWebhookError), or nothing. */
export function webhookBanner(e: WebhookError | null): string[] {
  if (!e) return [];
  return [`> 🚨 **The worker webhook is refusing launches:** ${describeWebhookError(e)}. No jobs can start until it's fixed: recreate the Agent job webhook from the control thread (\`t3/recreate-agent-job.md\`).`, ""];
}

/** The digest's "Needs you" lines for pipeline faults (src/faults.ts), listed before the repo items. */
export function faultLines(faults: PipelineFault[]): string[] {
  return faults.map((f) => `- ${f.severity === "warn" ? "⚠️" : "🛠"} **Pipeline: ${f.title}.** ${f.detail}. ${f.action}.`);
}

/** The digest's "Needs you" lines for stuck stacks: umbrella attention items with `stuck` set (ownerAttention). */
export function stuckLines(items: Attention[]): string[] {
  return items.filter((a) => a.stuck?.length).map((a) =>
    `- **${a.repo}**: ${a.url ? `[umbrella PR #${a.number}](${a.url})` : "the stack"} is stuck: ${a.detail}. ${a.action}.`);
}

/**
 * The digest's line for a review attention item: the agent PR waiting (linked when known), or, when it was closed or
 * merged (`detail` set), what became of it and what to do with the issue instead.
 */
export function reviewLine(a: Attention): string {
  const head = `- [${a.repo}#${a.number}](${a.url}) ${a.title}`;
  const pr = a.pr ? `[PR #${a.pr.number}](${a.pr.url})` : "";
  if (a.detail) return `${head} — ${a.pr ? a.detail.replace(`PR #${a.pr.number}`, pr) : a.detail}. ${a.action}.`;
  return `${head} — agent ${pr || "PR"} waiting for you`;
}

const finishedMs = (j: Job) => Date.parse(j.finishedAt ?? "") || 0;
const newestFirst = (a: Job, b: Job) => finishedMs(b) - finishedMs(a);
const filedOf = (j: Job) => j.filedIssues ?? (j.filedIssue ? [j.filedIssue] : []);
const issueRefs = (ns: number[]) => ns.map((n) => `#${n}`).join(", ");
const withSummary = (head: string, j: Job) => (j.summary ? `${head}: ${j.summary}` : head);

/**
 * What a later job must share with a job that didn't finish to count as its retry: the same repo and issue, or for a
 * job with no issue (a plan turn), the same repo and mode.
 */
const retryKey = (j: Job) => `${j.repo} ${j.issue != null ? `#${j.issue}` : j.mode}`;

/**
 * The digest's "## Last Nh" section (without its trailing blank line), from the jobs that finished in the window:
 * the counts in the header; then every job that didn't finish (blocked, failed, stalled), newest first, marked
 * "(retried: done)" when a later job for the same repo and issue finished done in the window; then the done jobs
 * grouped by repo (repos ordered by their newest done job), one line per issue: a plan job's filed issue whose
 * implement or task job also finished done shows only that job's line, as `#n: <its summary>`.
 */
export function lastWindowLines(finished: Job[], hours: number): string[] {
  if (!finished.length) return [`## Last ${hours}h (0 job(s) finished)`, "- no jobs finished"];
  const done = finished.filter((j) => j.status === "done").sort(newestFirst);
  const notDone = finished.filter((j) => j.status !== "done").sort(newestFirst);
  const out = [`## Last ${hours}h (${finished.length} job(s) finished: ${done.length} done, ${notDone.length} didn't finish)`];

  if (notDone.length) out.push(`**Didn't finish** (${notDone.length})`);
  for (const j of notDone) {
    const where = j.issue ? `#${j.issue}` : filedOf(j).length ? ` → filed ${issueRefs(filedOf(j))}` : "";
    const retried = done.some((d) => retryKey(d) === retryKey(j) && finishedMs(d) > finishedMs(j));
    out.push(`${withSummary(`- ${ICON[j.status] ?? "•"} ${j.mode} **${j.repo}**${where}`, j)}${retried ? " (retried: done)" : ""}`);
  }

  const repos = [...new Set(done.map((j) => j.repo))]; // done is newest first, so repos come in newest-job order
  for (const repo of repos) {
    const jobs = done.filter((j) => j.repo === repo);
    const plans = jobs.filter((j) => j.mode === "plan");
    const filed = new Set(plans.flatMap(filedOf));
    const worked = new Set(jobs.filter((j) => j.mode !== "plan" && j.issue != null).map((j) => j.issue!));
    out.push(`**${repo}** (${jobs.length} done)`);
    for (const j of jobs) {
      if (j.mode === "plan") {
        const all = filedOf(j);
        const left = all.filter((n) => !worked.has(n));
        if (all.length && !left.length) continue; // every issue it filed has its own done line below or above
        out.push(withSummary(`- ✅ plan${left.length ? ` → filed ${issueRefs(left)}` : ""}`, j));
      } else if (j.issue != null && filed.has(j.issue)) {
        out.push(withSummary(`- ✅ #${j.issue}`, j));
      } else {
        out.push(withSummary(`- ✅ ${j.mode}${j.issue != null ? ` #${j.issue}` : ""}`, j));
      }
    }
  }
  return out;
}

/**
 * Everything the digest reads from outside: job records, state and status, GitHub, the decision log and index, the
 * quota dashboard, the webhook file, the pause marker, pr-wait's CI-block record, local checkouts and the clock.
 * Tests swap these out (tests/digest.test.ts).
 */
export type DigestIO = {
  now: () => number;
  listJobs: typeof listJobs;
  searchOpenIssuesByLabels: (scopes: string[], labels: string[]) => Map<string, IssueRef[]>;
  openDecisions: typeof openDecisions;
  saveIndex: typeof saveIndex;
  pendingDecisions: () => ReturnType<typeof pendingDecisions>;
  fetchQuota: (cfg: Config, nowMs: number) => Promise<QuotaView>;
  readStatus: () => Record<string, any>;
  loadState: typeof loadState;
  readWebhook: typeof readWebhook;
  isPaused: () => boolean;
  openUmbrella: typeof openUmbrella;
  /** The newest agent PR for an agent:review issue; undefined when none, or when gh fails. One call per review issue. */
  taskPr: (repo: string, issue: number) => ReturnType<typeof taskPr>;
  readCiBlocked: typeof readCiBlocked;
  freshRepoStates: typeof freshRepoStates;
};

export const realDigestIO: DigestIO = {
  now: () => Date.now(),
  listJobs,
  searchOpenIssuesByLabels: (scopes, labels) => searchOpenIssuesByLabels(scopes, labels),
  openDecisions,
  saveIndex,
  pendingDecisions: () => pendingDecisions(),
  fetchQuota: (cfg, nowMs) => fetchQuota(cfg, nowMs),
  readStatus: () => readJson<Record<string, any>>(PATHS.status, {}),
  loadState,
  readWebhook,
  isPaused: () => existsSync(PATHS.paused),
  openUmbrella,
  taskPr: (repo, issue) => taskPr(repo, issue),
  readCiBlocked,
  freshRepoStates,
};

/** A failed GitHub call's cause for the digest: one line, without URLs or anything that looks like a credential. */
const causeOf = (e: unknown) => firstErrorLine(e instanceof Error ? e.message : String(e)) || "no error text";

type GithubLists = { needs: IssueRef[]; review: IssueRef[]; stacked: IssueRef[]; decisions: Decision[] };

/**
 * The digest's lists from GitHub, all or nothing: when any of them can't be read it's `{ error }`, the cause in one line,
 * so no section can pass a list nobody read off as an empty one.
 */
function readGithub(cfg: Config, io: DigestIO): GithubLists | { error: string } {
  try {
    const byLabel = io.searchOpenIssuesByLabels(searchScopes(cfg), ["agent:needs-human", "agent:review", "agent:stacked"]);
    const of = (label: string) => byLabel.get(label) ?? [];
    return { needs: of("agent:needs-human"), review: of("agent:review"), stacked: of("agent:stacked"), decisions: io.openDecisions(cfg) };
  } catch (e) {
    return { error: causeOf(e) };
  }
}

/** The "Ready for your review" line for a stack: its umbrella PR, that none is open yet, or that it couldn't be looked up. */
function umbrellaLine(a: Attention): string {
  if (a.lookupError !== undefined) return `- **${a.repo}**: ${a.title} (couldn't look up the umbrella PR: ${a.lookupError})`;
  return a.url ? `- **${a.repo}**: [${a.title}](${a.url}) — merge to land them` : `- **${a.repo}**: ${a.title} (umbrella PR not open yet)`;
}

/** How the digest's own closing line starts. `t3/digest-prompt.md` names it, so the thread posting the digest adds no line of its own. */
export const CLOSING_MARK = "**Today:**";

/**
 * The last line of a digest that couldn't read GitHub: what to do first, and that nothing here is an all-clear. Without
 * it, the thread that posts the digest would add its own closing line, possibly a false "Nothing needs you today.".
 */
function unreadClosingLine(listed: boolean): string {
  return `${CLOSING_MARK} get GitHub readable again first: check \`gh auth status\` (an outage or a rate limit passes on its own), then run \`agentctl digest\` again.` +
    `${listed ? ' Then see what is listed under "Needs you" above.' : ""} This digest can't tell whether anything else needs you.`;
}

/** The time a digest covers: at least this long without `--hours`, and at most DIGEST_MAX_HOURS however long ago the last one was. */
export const DIGEST_HOURS = 24;
export const DIGEST_MAX_HOURS = 7 * 24;

/**
 * The window of a digest without `--hours`: the time since the last one, between DIGEST_HOURS and DIGEST_MAX_HOURS, or
 * DIGEST_HOURS when none is on record. `since` is exact, so a digest that starts some minutes later than the day before
 * misses nothing; `hours` is its length in whole hours, for the text. `note` says so when a digest was missed, by the
 * same limit as the digest-overdue fault, which the digest leaves out.
 */
export function digestWindow(state: Pick<State, "digest">, now: number): { hours: number; since: number; note?: string } {
  const last = lastDigestAt(state, now) ?? now;
  const since = Math.max(now - DIGEST_MAX_HOURS * 3_600_000, Math.min(now - DIGEST_HOURS * 3_600_000, last));
  const hours = Math.round((now - since) / 3_600_000);
  if (now - last <= DIGEST_OVERDUE_HOURS * 3_600_000) return { hours, since };
  const none = `there was no digest since ${new Date(last).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return { hours, since, note: last < since ? `Covers the last ${hours}h, the most a digest goes back: ${none}, so anything older isn't listed.` : `Covers the last ${hours}h: ${none}.` };
}

/**
 * Morning summary: what needs the owner first (blockers, then decisions to make), then what's ready to merge, then what
 * happened. When GitHub can't be read it still reports everything known locally (faults, holds, jobs, capacity), and
 * says which lists are missing and why, ending with a closing line of its own (unreadClosingLine). Without
 * `explicitHours` it covers the time since the last digest (digestWindow).
 */
export async function digest(cfg: Config, explicitHours?: number, io: DigestIO = realDigestIO): Promise<string> {
  const now = io.now();
  const state = io.loadState();
  const { hours, since, note } = explicitHours === undefined ? digestWindow(state, now) : { hours: explicitHours, since: now - explicitHours * 3_600_000, note: undefined };
  const jobs = io.listJobs();
  const finished = jobs.filter((j) => j.finishedAt && Date.parse(j.finishedAt) >= since);
  const active = jobs.filter((j) => ACTIVE.includes(j.status));
  const github = readGithub(cfg, io);
  const unread = "error" in github;
  // Decisions that couldn't be read leave the index alone: a reply like "3: B" still means the last numbering shown.
  if (!unread) io.saveIndex(github.decisions);
  const quota = await io.fetchQuota(cfg, now);
  const status = io.readStatus();

  const out: string[] = [`# 🤖 Agent digest — ${new Date(now).toISOString().slice(0, 16).replace("T", " ")}`, ""];
  if (note) out.push(`> 🕘 ${note}`, "");
  if (io.isPaused()) out.push("> ⏸ **The pipeline is paused.** Run `agentctl resume` to restart it.", "");
  const webhook = io.readWebhook();
  if (!webhook) out.push("> ⚠️ **Not configured:** no webhook URL, so no jobs can launch.", "");
  out.push(...webhookBanner(activeWebhookError(state, webhook)));

  if (unread) {
    out.push(`> ⚠️ **GitHub couldn't be read, so this digest is incomplete, not an all-clear:** ${github.error}. Issues waiting on you, decisions and PRs to review are missing below. Check \`gh auth status\`, then run \`agentctl digest\` again.`, "");
  }

  const repoStates = io.freshRepoStates(state.repos, state.repoCache?.repos ?? [], cfg, new Date(now));
  const ciBlocked = recentCiBlocked(io.readCiBlocked(), now);
  const excluded = (repo: string) => isExcluded(cfg, repo);
  const attention = unread ? localHolds(repoStates, ciBlocked, excluded) : ownerAttention({
    ...github, repoStates, ciBlocked, excluded,
    umbrellaFor: (repo) => {
      try {
        return io.openUmbrella(repo, cfg.stackBranch);
      } catch (e) {
        return { error: causeOf(e) }; // costs this repo its PR link, not the digest
      }
    },
    taskPrFor: (repo, issue) => io.taskPr(repo, issue),
    stackCap: cfg.maxStackedPerRepo,
    now,
  });
  const of = <K extends Attention["kind"]>(kind: K) => attention.filter((a) => a.kind === kind);
  const stuck = of("umbrella").filter((a) => a.stuck);
  const needsYou = [...of("needs-human"), ...of("local-checkout"), ...of("ci-blocked")];
  // A digest being printed isn't overdue: its note says what was missed.
  const faults = faultsFrom(status, state, jobs, now, hours, excluded, since).filter((f) => f.kind !== "digest-overdue");
  const count = faults.length + needsYou.length + stuck.length;
  out.push(`## ⚠️ Needs you (${!unread ? count : count ? `at least ${count}` : "unknown"})`, ...faultLines(faults));
  for (const a of needsYou) {
    out.push(a.kind === "needs-human"
      ? `- [${a.repo}#${a.number}](${a.url}) ${a.title}${a.waitingOn ? ` — waiting on your decision ${a.waitingOn.map((n) => `#${n}`).join(", ")} below` : ""}`
      : a.kind === "ci-blocked"
        ? `- **${a.repo}**: ${a.title}. ${a.detail}${a.url ? ` ([PR #${a.number}](${a.url}))` : ""}. ${a.action}.`
        : `- **${a.repo}** local checkout: ${a.detail}${a.blocking ? " — agents skip this repo until it's fixed" : ""}`);
  }
  out.push(...stuckLines(stuck));
  if (unread) out.push("- Blocked issues and stuck stacks couldn't be read from GitHub.");
  else if (!count) out.push("- nothing");
  out.push("");

  out.push(...(unread
    ? ["## ❓ Decisions for you (unknown)", "- Open decisions couldn't be read from GitHub. To answer one anyway, name its issue, e.g. `owner/resume#7: B`: a bare number means the last list `agentctl` printed, and running it again can renumber.", ""]
    : renderDecisions(github.decisions)));
  const pending = Object.entries(io.pendingDecisions()).filter(([r]) => !excluded(r));
  if (pending.length) {
    const n = pending.reduce((a, [, v]) => a + v.length, 0);
    out.splice(out.length - 1, 0, `_Agents are acting on ${n} answer(s) you already gave: ${pending.map(([r, v]) => `${r.split("/")[1]} (${v.map((d) => `#${d.number}`).join(", ")})`).join("; ")}._`);
  }

  out.push(`## 👀 Ready for your review`);
  out.push(...of("umbrella").map(umbrellaLine));
  for (const a of of("review")) out.push(reviewLine(a));
  if (unread) out.push("- Stacked improvements and agent PRs couldn't be read from GitHub.");
  else if (!of("umbrella").length && !of("review").length) out.push("- nothing");
  out.push("");

  out.push(...lastWindowLines(finished, hours), "");

  out.push(`## Running now (${active.length})`);
  out.push(...(active.length ? active.map((j) => `- ${ICON[j.status]} ${j.mode} **${j.repo}**${j.issue ? `#${j.issue}` : ""} (started ${j.createdAt.slice(11, 16)} UTC)`) : ["- idle"]), "");

  out.push(`## Capacity`);
  out.push(`- Quota: **${quota.state}** — ${quota.detail}`);
  out.push(`- Weekly projection: ${describeProjection(projectWeek(quota, now), quota.week?.budget)}`);
  const pruned = t3PruneLine(cfg, state, now, hours, since);
  if (pruned) out.push(pruned);
  if (status.decision) out.push(`- Last pump decision (${String(status.at).slice(11, 16)} UTC): ${status.decision}`);
  if (unread) out.push("", unreadClosingLine(count > 0));
  return out.join("\n");
}

/** What `agentctl digest` uses besides the digest's own reads. Tests swap these out. */
export type DigestRunIO = DigestIO & { print: (md: string) => void; updateState: (mutate: (s: State) => void) => unknown; log: typeof log };

export const realDigestRunIO: DigestRunIO = {
  ...realDigestIO,
  print: (md) => console.log(md),
  // Like a review's outcome (src/helpers.ts): never replace a state.json that can't be read with one holding only this.
  updateState: (mutate) => updateState(mutate, { refuseUnreadable: true }),
  log,
};

/**
 * `agentctl digest`: print the digest, then, unless `hours` was given (it may cover less), record it in state.digest for
 * the next one's window and the digest-overdue fault. What's recorded is the time the digest started, where its window
 * ends, so a job that finishes while it's put together is in the next one. A failed save is only logged.
 */
export async function runDigest(cfg: Config, hours: number | undefined, io: DigestRunIO = realDigestRunIO): Promise<void> {
  const now = io.now();
  io.print(await digest(cfg, hours, { ...io, now: () => now }));
  if (hours !== undefined) return;
  try {
    // Of two digests that overlap, the later start stays, whichever saves last. An unusable time on record is replaced.
    io.updateState((s) => void (s.digest = { lastAt: new Date(Math.max(now, lastDigestAt(s, io.now()) ?? now)).toISOString() }));
  } catch (e) {
    io.log(`digest: couldn't record that it ran: ${tickErrorText(e)}`);
  }
}
