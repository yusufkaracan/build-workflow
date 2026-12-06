import { PATHS, type Config } from "./config";
import { graphql } from "./github";
import { firstErrorLine } from "./faults";
import { beat } from "./jobs";
import { log, run, sleep } from "./sh";
import { readJson, writeJson } from "./store";

/**
 * Wait until every check AND every code review on a PR has finished, so the agent addresses all
 * findings in one round and never merges while a reviewer is still working. Review bots seen on the
 * owner's repos and how they're detected:
 *   Greptile (check run), CodeRabbit (check run "CodeRabbit"; older installs used a commit status), Copilot (review request),
 *   Codex connector (hidden `codex-review-state` JSON in its comment), plus a generic "in progress" text check.
 * Agents comment through the owner's account, so comments by the owner that start with 🤖 are the
 * agent's own and are ignored.
 */
export type PrSnapshot = {
  view: any;
  inline: any[];
  /** detailsUrls of check runs GitHub refused to start (see `fetchNotStarted`). */
  notStarted?: string[];
};
export type PrAnalysis = {
  head: string;
  pending: string[];
  failedChecks: string[];
  /** Checks GitHub Actions refused to start (billing), so they never ran. Not counted in failedChecks. */
  notStarted: string[];
  /** The workflow runs those checks belong to, for `gh run rerun <id> --failed`. */
  notStartedRuns: number[];
  /** What happened to the newest-started GitHub Actions job on the head: refused (Actions is refusing jobs in this repo), ran on a runner, or null (no Actions jobs finished). */
  actionsLatest: "refused" | "ran" | null;
  /** When GitHub last refused, and last started, an Actions job on the head (ISO), or null. */
  refusedAt: string | null;
  ranAt: string | null;
  checks: { name: string; result: string }[];
  lastActivity: number;
  reviewers: string[];
  reviews: { author: string; state: string; commit?: string; submittedAt: string; body: string }[];
  comments: { author: string; createdAt: string; body: string }[];
  inline: { author: string; path: string; line: number | null; createdAt: string; body: string }[];
};

const IN_PROGRESS = /review(ing)? (is )?(still )?in progress|currently (reviewing|processing)|is reviewing your|reviewing your (changes|pull request|code)|review (has )?started/i;
const DONE_STATES = ["completed", "complete", "skipped", "failed", "error", "cancelled", "canceled"];
const FAILED = ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];
const ACTIONS_JOB = /\/actions\/runs\/\d+\/job\/\d+/;
/**
 * GitHub's annotation on a job it refused to start because the account can't pay for it: included
 * minutes or budget used up, or a failed payment. On game on 2026-11-21 every such job was a FAILURE
 * that lasted 1–4 s on no runner, with "The job was not started because recent account payments have
 * failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings".
 */
export const NOT_STARTED_RE = /job was not started because[^.]*(spending limit|payment|billing)/i;
const trunc = (s: string | null | undefined, n: number) => {
  const t = (s ?? "").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

export const isAgentText = (login: string, body: string | null | undefined, owner: string) =>
  login.toLowerCase() === owner.toLowerCase() && /^\s*🤖/u.test(body ?? "");

export function analyzePr(snap: PrSnapshot, owner: string): PrAnalysis {
  const v = snap.view ?? {};
  const refused = new Set(snap.notStarted ?? []);
  const pending: string[] = [];
  const failed: string[] = [];
  const refusedJobs: { key: string; name: string; run?: number }[] = [];
  const ranJobs = new Set<string>();
  let lastRefused = -Infinity;
  let lastRan = -Infinity;
  const checks: { name: string; result: string }[] = [];
  const times: number[] = [];
  const t = (s?: string | null) => {
    const n = s ? Date.parse(s) : NaN;
    if (!Number.isNaN(n)) times.push(n);
  };
  const reviewers = new Set<string>();

  for (const c of v.statusCheckRollup ?? []) {
    if (c.__typename === "StatusContext") {
      const name = c.context ?? "status";
      checks.push({ name, result: c.state });
      if (["PENDING", "EXPECTED"].includes(c.state)) pending.push(`status "${name}" is ${String(c.state).toLowerCase()}`);
      if (["FAILURE", "ERROR"].includes(c.state)) failed.push(name);
      t(c.startedAt);
    } else {
      const name = c.name ?? c.workflowName ?? "check";
      const key = `${c.workflowName ?? ""}\u0000${name}`;
      const done = c.status === "COMPLETED";
      const wasRefused = done && !!c.detailsUrl && refused.has(c.detailsUrl);
      checks.push({ name, result: wasRefused ? "NOT_STARTED" : done ? c.conclusion : c.status });
      if (!done) pending.push(`check "${name}" is ${String(c.status ?? "pending").toLowerCase()}`);
      else if (wasRefused) refusedJobs.push({ key, name, run: Number(String(c.detailsUrl).match(/\/actions\/runs\/(\d+)/)?.[1]) || undefined });
      else if (FAILED.includes(c.conclusion)) failed.push(name);
      // SUCCESS proves a runner took the job; so does a FAILURE that wasn't refused (it ran and failed).
      const ran = done && !wasRefused && ["SUCCESS", "FAILURE", "TIMED_OUT"].includes(c.conclusion);
      if (ran) ranJobs.add(key);
      if (done && ACTIONS_JOB.test(c.detailsUrl ?? "")) {
        // By start time: a long job that started before a refusal and finished after it doesn't show Actions works.
        const at = Date.parse(c.startedAt ?? c.completedAt ?? "") || 0;
        if (wasRefused) lastRefused = Math.max(lastRefused, at);
        else if (ran) lastRan = Math.max(lastRan, at);
      }
      t(c.startedAt);
      t(c.completedAt);
    }
    const name = c.context ?? c.name ?? "";
    if (/review|rabbit|greptile|copilot|codex|macroscope|sourcery|sonar/i.test(name)) reviewers.add(name);
  }

  for (const r of v.reviewRequests ?? []) pending.push(`review requested from ${r.login ?? r.name ?? r.slug ?? "a reviewer"} not submitted yet`);

  const reviews = (v.reviews ?? [])
    .filter((r: any) => !isAgentText(r.author?.login ?? "", r.body, owner))
    .map((r: any) => ({ author: r.author?.login ?? "?", state: r.state, commit: r.commit?.oid?.slice(0, 7), submittedAt: r.submittedAt, body: trunc(r.body, 1500) }));
  for (const r of v.reviews ?? []) t(r.submittedAt);
  for (const r of reviews) reviewers.add(r.author);

  const comments: PrAnalysis["comments"] = [];
  const latestByAuthor = new Map<string, any>();
  for (const c of v.comments ?? []) {
    t(c.createdAt);
    t(c.lastEditedAt);
    const login = c.author?.login ?? "";
    if (isAgentText(login, c.body, owner)) continue;
    comments.push({ author: login, createdAt: c.createdAt, body: trunc(c.body, 1500) });
    if (login.toLowerCase() !== owner.toLowerCase()) {
      latestByAuthor.set(login, c);
      reviewers.add(login);
    }
  }
  for (const [login, c] of latestByAuthor) {
    const body: string = c.body ?? "";
    const m = body.match(/codex-review-state:v1 (\{[\s\S]*?\})\s*-->/) ?? body.match(/codex-review-state:v1 (\{.*\})/);
    if (m) {
      try {
        const s = JSON.parse(m[1])?.code_review?.status;
        if (s && !DONE_STATES.includes(String(s).toLowerCase())) pending.push(`${login} review is ${s}`);
      } catch {}
    } else if (IN_PROGRESS.test(body)) pending.push(`${login} says its review is in progress`);
  }

  const inline = (snap.inline ?? [])
    .filter((c: any) => !isAgentText(c.user?.login ?? "", c.body, owner))
    .map((c: any) => ({ author: c.user?.login ?? "?", path: c.path, line: c.line ?? c.original_line ?? null, createdAt: c.created_at, body: trunc(c.body, 800) }));
  for (const c of snap.inline ?? []) {
    t(c.created_at);
    t(c.updated_at);
  }
  for (const c of inline) if (c.author.toLowerCase() !== owner.toLowerCase()) reviewers.add(c.author);
  for (const c of v.commits ?? []) t(c.committedDate);

  const uncovered = refusedJobs.filter((j) => !ranJobs.has(j.key));
  return {
    head: v.headRefOid ?? "",
    pending,
    failedChecks: failed,
    // A push run and a pull_request run test the same head with the same jobs. A refused job that ran in
    // the other run (on game#34 on 2026-11-21 only the pull_request run was re-run) needs nothing more.
    notStarted: [...new Set(uncovered.map((j) => j.name))],
    notStartedRuns: [...new Set(uncovered.flatMap((j) => (j.run ? [j.run] : [])))],
    actionsLatest: lastRefused === -Infinity && lastRan === -Infinity ? null : lastRefused > lastRan ? "refused" : "ran",
    refusedAt: lastRefused > 0 ? new Date(lastRefused).toISOString() : null,
    ranAt: lastRan > 0 ? new Date(lastRan).toISOString() : null,
    checks,
    lastActivity: times.length ? Math.max(...times) : 0,
    reviewers: [...reviewers],
    reviews,
    comments,
    inline,
  };
}

// ---------- checks GitHub refused to start ----------

/** The head commit's check runs, with the first annotations of each. `gh pr view` leaves annotations out. */
export function notStartedQuery(repo: string, pr: number, after: string | null): string {
  const [owner, name] = repo.split("/");
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${pr}) {
    commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100${after ? `, after: ${JSON.stringify(after)}` : ""}) {
      pageInfo { hasNextPage endCursor }
      nodes { __typename ... on CheckRun { detailsUrl conclusion annotations(first: 3) { nodes { message } } } }
    } } } } }
  } } }`;
}

/** detailsUrls of the failed check runs whose annotation says GitHub refused to start the job. */
export function refusedFromContexts(nodes: any[]): string[] {
  return (nodes ?? [])
    .filter((n) => n?.__typename === "CheckRun" && n.conclusion === "FAILURE" && n.detailsUrl)
    .filter((n) => (n.annotations?.nodes ?? []).some((a: any) => NOT_STARTED_RE.test(a?.message ?? "")))
    .map((n) => n.detailsUrl);
}

/**
 * Check runs on the PR's head that GitHub refused to start. One extra GraphQL call (paged), made only
 * when a check failed. null means unknown: an error, a partial answer, or a head that moved since
 * `gh pr view`. Those checks then count as failures, as they did before, and the ci-blocked record is
 * left alone (without the annotations, a refused job looks like one that ran and failed).
 */
export function fetchNotStarted(repo: string, pr: number, head: string): string[] | null {
  const out: string[] = [];
  try {
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      const r = graphql(notStartedQuery(repo, pr, after), 30_000);
      const commit = r.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit;
      const rollup = commit?.statusCheckRollup?.contexts;
      if (r.errors.length || !rollup || commit.oid !== head) return null;
      out.push(...refusedFromContexts(rollup.nodes));
      if (!rollup.pageInfo?.hasNextPage) return out;
      after = rollup.pageInfo.endCursor;
    }
    return null; // more than 500 checks: don't trust a partial list
  } catch {
    return null;
  }
}

/**
 * Per repo, what pr-wait has seen of GitHub Actions refusing jobs, stamped with GitHub's own times (when
 * a job was refused or started), not when pr-wait ran, so re-reading an old head changes nothing:
 * `lastSeen` is the newest refusal (with its PR and checks), `since` when that block began, `lastRan`
 * the newest job a runner took. A repo is blocked while its newest refusal is later than its newest
 * run. The digest and overview list it under "Needs you" (recentCiBlocked).
 */
export type CiBlockedEntry = { since?: string; lastSeen?: string; lastRan?: string; pr?: number; checks?: string[] };
export type CiBlocked = Record<string, CiBlockedEntry>;
/** Older refusals aren't listed: nothing has been refused since, and the monthly reset may have lifted it. */
export const CI_BLOCKED_SHOW_MS = 3 * 86_400_000;

const ms = (iso?: string | null) => (iso ? Date.parse(iso) : NaN);
const later = (a?: string | null, b?: string | null) => !!a && !(ms(a) <= ms(b)); // a is set and after b (or b unset)
const isBlocked = (e?: CiBlockedEntry) => !!e?.lastSeen && later(e.lastSeen, e.lastRan);
/** Start of the UTC month containing `t`, when GitHub resets included Actions minutes and budgets. */
const monthStart = (t: number) => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};

/** Fold one finished pr-wait's analysis into the record. */
export function noteCiBlocked(prev: CiBlocked, repo: string, pr: number, a: Pick<PrAnalysis, "notStarted" | "refusedAt" | "ranAt">): CiBlocked {
  const p = prev[repo] ?? {};
  const e: CiBlockedEntry = { ...p };
  if (later(a.ranAt, e.lastRan)) e.lastRan = a.ranAt!;
  if (later(a.refusedAt, e.lastRan) && later(a.refusedAt, p.lastSeen)) {
    // The same block if it was still on (no job started since its last refusal, counting this head's)
    // and that refusal is recent and from this month; otherwise a new one starts.
    const ongoing = isBlocked({ ...p, lastRan: e.lastRan }) && ms(a.refusedAt) - ms(p.lastSeen) <= CI_BLOCKED_SHOW_MS
      && ms(p.lastSeen) >= monthStart(ms(a.refusedAt));
    Object.assign(e, { since: ongoing && p.since ? p.since : a.refusedAt!, lastSeen: a.refusedAt!, pr, checks: a.notStarted.slice(0, 5) });
  }
  return JSON.stringify(e) === JSON.stringify(p) ? prev : { ...prev, [repo]: e };
}

/**
 * Repos blocked now: refused in the last 3 days and since this month's reset. A block still on after
 * the reset (a failed payment) comes back by itself: pr-wait advises one re-run of the old refusals,
 * and GitHub refusing that re-run is a new sighting.
 */
export function recentCiBlocked(all: CiBlocked, now: number): CiBlocked {
  return Object.fromEntries(Object.entries(all).filter(([, e]) =>
    isBlocked(e) && now - ms(e.lastSeen) <= CI_BLOCKED_SHOW_MS && ms(e.lastSeen) >= monthStart(now)));
}

export const readCiBlocked = (): CiBlocked => readJson<CiBlocked>(PATHS.ciBlocked, {});

function recordCiBlocked(repo: string, pr: number, a: PrAnalysis) {
  try {
    const prev = readCiBlocked();
    const next = noteCiBlocked(prev, repo, pr, a);
    if (next === prev) return;
    writeJson(PATHS.ciBlocked, next);
    const now = Date.now();
    const was = !!recentCiBlocked(prev, now)[repo];
    const is = !!recentCiBlocked(next, now)[repo];
    if (is && !was) log(`ci-blocked: GitHub Actions refused to start ${a.notStarted.length || "some"} check(s) on ${repo}#${pr}`);
    if (was && !is) log(`ci-blocked: GitHub Actions ran jobs on ${repo}#${pr} again`);
  } catch {} // bookkeeping for the digest must never fail a pr-wait
}

/**
 * Re-analyze a finished PR with the checks GitHub refused to start. `known` is false when the lookup
 * failed: the refused checks then stay ordinary failures, and the ci-blocked record mustn't be touched.
 */
export function withNotStarted(snap: PrSnapshot, owner: string, a: PrAnalysis, lookup: () => string[] | null): { a: PrAnalysis; known: boolean } {
  if (!a.failedChecks.length) return { a, known: true }; // only a failed check can be a refused one
  const notStarted = lookup();
  if (notStarted === null) return { a, known: false };
  return { a: notStarted.length ? analyzePr({ ...snap, notStarted }, owner) : a, known: true };
}

// ---------- the wait ----------

export type PrWaitResult = "complete" | "complete-ci-blocked" | "complete-with-failures" | "timeout" | "error" | "stopped" | `pr-${string}`;

/** Exit 0 = everything finished and checks pass, 1 = finished with failing checks, 2 = timed out, 3 = PR not open,
 *  4 = finished and nothing failed, but GitHub refused to start some checks (billing), so they never ran.
 *  prWait itself also exits 5 = gh can't read the PR or its inline review comments (wrong number or repo, expired login,
 *  rate limit) and 6 = the job was stopped. */
export function prWaitOutcome(prState: string, settled: boolean, a: Pick<PrAnalysis, "failedChecks" | "notStarted">): { result: PrWaitResult; code: number } {
  if (prState !== "OPEN") return { result: `pr-${prState.toLowerCase()}`, code: 3 };
  if (!settled) return { result: "timeout", code: 2 };
  if (a.failedChecks.length) return { result: "complete-with-failures", code: 1 };
  if (a.notStarted.length) return { result: "complete-ci-blocked", code: 4 };
  return { result: "complete", code: 0 };
}

/** A refusal older than this may predate the owner fixing billing, so one re-run is worth trying first. */
export const RERUN_AFTER_MS = 60 * 60_000;

/** What to tell the agent about checks GitHub refused to start. */
export function notStartedAdvice(a: Pick<PrAnalysis, "notStarted" | "notStartedRuns" | "actionsLatest" | "refusedAt">, repo: string, now: number): string {
  const head = `GitHub Actions refused to start ${a.notStarted.length} check(s): ${a.notStarted.join(", ")}. The account's included Actions minutes or budget ran out (or a payment failed), so they never ran. That isn't caused by your change.`;
  const rerun = a.notStartedRuns.length
    ? a.notStartedRuns.map((id) => `\`gh run rerun ${id} --failed --repo ${repo}\``).join(", ")
    : "`gh run rerun <run-id> --failed` for each of their runs";
  const local = "run those same suites locally through `agentctl heavy` and treat your local results as their gate; say in one 🤖 PR comment which suites you ran and how they went";
  if (a.actionsLatest === "ran")
    return `${head} Jobs have started on this PR since then, so the block looks lifted: re-run them once (${rerun}), then run pr-wait again. If they're refused again, ${local}.`;
  const old = a.refusedAt && now - ms(a.refusedAt) > RERUN_AFTER_MS;
  return `${head} ${old ? `They were refused at ${a.refusedAt!.slice(0, 16).replace("T", " ")} UTC, so billing may have been fixed since: re-run them once (${rerun}), then run pr-wait again. If they're refused again, ${local}.` : `Pushing again won't start them, so ${local}.`} Don't file a decision about it: pr-wait records the block and the owner sees it in the digest.`;
}

/** How long pr-wait sleeps between looks at the PR. */
export const PR_WAIT_POLL_MS = 45_000;
/** Failed reads of the PR in a row (`gh pr view`, or the inline comments after it) after which pr-wait gives up with exit 5. */
export const PR_VIEW_MAX_FAILURES = 5;
export const PR_WAIT_ERROR = 5;
export const PR_WAIT_STOPPED = 6;

/** What prWait talks to outside itself: gh, the clock, the job's heartbeat and the ci-blocked record. Tests swap these out. */
export type PrWaitIO = {
  run: (cmd: string[]) => { code: number; stdout: string; stderr: string };
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
  beat: (jobId: string) => { ok: boolean; text: string };
  fetchNotStarted: typeof fetchNotStarted;
  recordCiBlocked: typeof recordCiBlocked;
  print: (text: string) => void;
};
const realPrWaitIO: PrWaitIO = {
  run: (cmd) => run(cmd),
  sleep,
  now: Date.now,
  beat: (jobId) => beat(jobId, undefined, true),
  fetchNotStarted,
  recordCiBlocked,
  print: (text) => console.log(text),
};

/** What to tell the agent when gh can't read the PR. */
export function viewErrorAdvice(repo: string, pr: number): string {
  return `gh couldn't read ${repo}#${pr}. Check the PR number and repo: \`gh pr list --repo ${repo} --head <your branch>\` shows your branch's PR (an issue number isn't a PR number). Then check \`gh auth status\`: an expired login fails every call. Fix what's wrong and run pr-wait again. If it still fails, take the needs-human path.`;
}

/** What to tell the agent when gh read the PR but not its inline review comments. */
export function inlineErrorAdvice(repo: string, pr: number): string {
  return `gh read ${repo}#${pr} but not its inline review comments, where CodeRabbit, Greptile and Copilot put most findings, so the reviews can't be judged finished. A rate limit (HTTP 403 or 429, "rate limit") clears by itself: wait a few minutes and run pr-wait again. Otherwise check \`gh auth status\`: an expired login fails every call. Don't stack or merge on this result. If it still fails, take the needs-human path.`;
}

/**
 * Read the PR's inline review comments (one JSON object per line from `gh api --jq '.[]'`). A failed call or a line
 * that isn't JSON is an error, never an empty list: a missing comment would hide a reviewer's finding.
 */
export function readInline(io: Pick<PrWaitIO, "run">, repo: string, pr: number): { inline: any[] } | { error: string } {
  const path = `repos/${repo}/pulls/${pr}/comments`;
  const r = io.run(["gh", "api", "--paginate", path, "--jq", ".[]"]);
  if (r.code !== 0) return { error: `gh api ${path}: ${firstErrorLine(r.stderr) || `exited ${r.code}`}` };
  const inline: any[] = [];
  for (const line of r.stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      inline.push(JSON.parse(line));
    } catch {
      return { error: `gh api ${path} printed a line that isn't JSON` };
    }
  }
  return { inline };
}

export async function prWait(jobId: string | undefined, repo: string, pr: number, cfg: Config, io: PrWaitIO = realPrWaitIO): Promise<number> {
  const owner = cfg.owners[0];
  const P = cfg.prWait;
  const start = io.now();
  const deadline = start + P.timeoutMinutes * 60_000;
  let failures = 0;
  /** Whether the latest failure was the inline-comments read (not `gh pr view`), for the advice on giving up. */
  let inlineFailed = false;
  /** The last complete snapshot (view and inline comments), so a deadline that falls in a run of failed reads still reports a timeout. */
  let last: { view: any; inline: any[]; a: PrAnalysis; at: number } | null = null;

  /** Look up the checks GitHub refused to start on a fresh, open view and fold them into the ci-blocked record. The
   *  inline comments play no part in it, so a view whose comments couldn't be read still counts. */
  const noteCi = (view: any, inline: any[], a: PrAnalysis): PrAnalysis => {
    const r = withNotStarted({ view, inline }, owner, a, () => io.fetchNotStarted(repo, pr, view.headRefOid));
    if (r.known) io.recordCiBlocked(repo, pr, r.a);
    return r.a;
  };
  /** The head whose CI state a poll with unreadable comments already recorded, so each head costs one lookup at most. */
  let notedHead = "";

  /** `stale` is set when gh failed at the deadline and this reports the last complete read. `inlineError` is set when a
   *  closed PR is reported although its inline comments couldn't be read. */
  const report = (view: any, inline: any[], analysis: PrAnalysis, settled: boolean, now: number, stale?: { at: number; error: string }, inlineError?: string): number => {
    let a = analysis;
    const waited = (now - start) / 60_000;
    // A stale view's checks may be out of date: they mustn't touch the shared ci-blocked record (the owner's billing alert).
    if (view.state === "OPEN" && !stale) a = noteCi(view, inline, a);
    const { result, code } = prWaitOutcome(view.state, settled, a);
    const blocked = a.notStarted.length ? ` ${notStartedAdvice(a, repo, io.now())}` : "";
    const next =
      result === "complete" || result === "complete-with-failures"
        ? `All checks and reviews have finished. Read every finding below (and the full threads with gh if needed), address all substantive ones in ONE round, push once, then run pr-wait again. Merge only after a pr-wait that comes back complete with nothing left to fix.${blocked}`
        : result === "complete-ci-blocked"
          ? `All reviews and every check that ran have finished. Read every finding below (and the full threads with gh if needed), address all substantive ones in ONE round, push once, then run pr-wait again. Merge only after a pr-wait that comes back complete, or complete-ci-blocked with your local runs of the blocked suites passing, with nothing left to fix.${blocked}`
          : result === "timeout"
            ? `Still pending after ${P.timeoutMinutes} min: ${a.pending.join("; ")}. Run pr-wait once more. If the same reviewers are still pending after that, say so in a PR comment and continue without them.${blocked}`
            : `The PR is no longer open.${inlineError ? " Its inline review comments couldn't be read, so inlineComments is null, not empty: read them with gh if you need them." : ""}`;
    // An old view can't confirm that reviewers are still pending, so it mustn't count toward continuing without them.
    const staleNote = stale
      ? `gh couldn't read the PR at the deadline (${stale.error}), so this result is from its last view, at ${new Date(stale.at).toISOString().slice(0, 16).replace("T", " ")} UTC. It doesn't count as a timeout for continuing without reviewers: run pr-wait again, and if gh still can't read the PR, follow what that run says. `
      : "";
    io.print(JSON.stringify({
      result, pr: view.url, head: a.head.slice(0, 7), waitedMinutes: Math.round(waited),
      ...(stale ? { stale: true, lastViewAt: new Date(stale.at).toISOString(), lastReadError: stale.error } : {}),
      pending: a.pending, failedChecks: a.failedChecks, notStarted: a.notStarted, notStartedRuns: a.notStartedRuns, checks: a.checks, reviewers: a.reviewers,
      reviews: a.reviews, comments: a.comments, inlineComments: inlineError ? null : a.inline,
      ...(inlineError ? { inlineReadError: inlineError } : {}),
      next: staleNote + next,
    }, null, 2));
    return code;
  };

  for (;;) {
    // A job that was reaped, finished or stalled must not be kept alive by its pr-wait (one left running in the
    // background of a thread that already ended, say): stop before looking at the PR again.
    if (jobId) {
      const b = io.beat(jobId);
      if (!b.ok) {
        io.print(JSON.stringify({ result: "stopped" satisfies PrWaitResult, detail: b.text }, null, 2));
        return PR_WAIT_STOPPED;
      }
    }
    const vr = io.run(["gh", "pr", "view", String(pr), "--repo", repo, "--json", "state,url,headRefOid,reviewRequests,reviews,comments,statusCheckRollup,commits"]);
    let view: any = null;
    let error = "";
    if (vr.code === 0) {
      try {
        view = JSON.parse(vr.stdout);
      } catch {
        error = "gh pr view printed output that isn't JSON";
      }
    } else error = firstErrorLine(vr.stderr) || `gh pr view exited ${vr.code}`;
    const now = io.now();
    let inline: any[] | null = null;
    if (view) {
      const ir = readInline(io, repo, pr);
      if ("inline" in ir) inline = ir.inline;
      else {
        // A closed PR needs no more waiting: report it now, saying its inline comments are missing. An open one treats a
        // failed comments read like a failed view: without them CodeRabbit's findings would vanish from a "complete".
        if (view.state !== "OPEN") return report(view, [], analyzePr({ view, inline: [] }, owner), false, now, undefined, ir.error);
        error = ir.error;
        // The comments gate the reviews, not CI: once CI has finished on this head, record it in this same poll (the
        // annotations match this head) for the owner's billing alert, as a settling poll did before, whatever ends the run.
        const ci = analyzePr({ view, inline: [] }, owner);
        if (!ci.pending.length && ci.head !== notedHead) {
          noteCi(view, [], ci);
          notedHead = ci.head;
        }
      }
    }
    inlineFailed = !!view && !inline;
    if (view && inline) {
      failures = 0;
      const a = analyzePr({ view, inline }, owner);
      const waited = (now - start) / 60_000;
      const quiet = a.lastActivity ? (now - a.lastActivity) / 60_000 : Infinity;
      const settled = a.pending.length === 0 && waited >= P.minWaitMinutes && quiet >= P.settleMinutes;
      if (view.state !== "OPEN" || settled || now > deadline) return report(view, inline, a, settled, now);
      last = { view, inline, a, at: now };
    } else {
      failures++;
      // The deadline holds whether or not gh answered: a view that keeps failing must not keep the job alive. Once a
      // view has succeeded, the deadline reports a timeout from it (marked stale) before the failure cap applies.
      if (now > deadline && last) return report(last.view, last.inline, last.a, false, now, { at: last.at, error });
      if (failures >= PR_VIEW_MAX_FAILURES || now > deadline) {
        io.print(JSON.stringify({ result: "error" satisfies PrWaitResult, pr, repo, attempts: failures, detail: error, next: inlineFailed ? inlineErrorAdvice(repo, pr) : viewErrorAdvice(repo, pr) }, null, 2));
        return PR_WAIT_ERROR;
      }
    }
    await io.sleep(PR_WAIT_POLL_MS);
  }
}
