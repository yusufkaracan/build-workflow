// Runs the pump's launch path against fake webhooks and fake GitHub labels, on the scratch state folder in
// AGENT_HOME, and prints what it saw as JSON for tests/pump.test.ts. It is a separate process because PATHS is
// fixed when src/config is first imported, and bun test shares modules between test files.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATHS, readConfig } from "../../src/config";
import { LABELS_VERSION } from "../../src/github";
import { finish, type FinishIO } from "../../src/jobs";
import { launchAll, tick, type LaunchIO } from "../../src/pump";
import type { QuotaView } from "../../src/quota";
import type { Launch } from "../../src/select";
import { dayKey, ensureDirs, failedAttempts, listJobs, loadJob, saveJob, type RepoInfo, type State } from "../../src/store";

if (!process.env.AGENT_HOME?.startsWith(tmpdir())) {
  console.error("pump-launch: run only with AGENT_HOME set to a scratch folder");
  process.exit(2);
}

ensureDirs();
/** The real T3 worktree prune would scan this machine's ~/.t3; ticks here run without it. */
const NO_T3_PRUNE = () => {};
const URL_A = "https://hooks.example.test/secret-token-a";
const URL_B = "https://hooks.example.test/secret-token-b";
const cfg = readConfig(undefined, null, null);
const quota: QuotaView = { state: "normal", maxWorkers: 3, teamAllowed: false, codexReview: true, detail: "test" };
const repo = (slug: string): RepoInfo => ({ slug, localPath: `/x/${slug}`, defaultBranch: "main", hasWorkflows: false, pushedAt: "", eligible: true });
const repos = ["o/a", "o/b", "o/c", "o/d"].map(repo);
// o/d's labels were never set up (scenario 13).
const state: State = { repos: Object.fromEntries(repos.filter((r) => r.slug !== "o/d").map((r) => [r.slug, { labelsVersion: LABELS_VERSION }])), plansByDay: {} };
const impl = (repo: string, issue: number): Launch => ({ mode: "implement", repo, issue, title: `i${issue}`, reason: "filed improvement" });
const plan = (repo: string): Launch => ({ mode: "plan", repo, reason: "pipeline empty: improvement turn" });

// A number answers with that status; "throw" is a refused connection (nothing was sent); "timeout" and "reset" are
// failures after the POST went out, when T3 may have started the thread; { status, body } answers with that body.
type Answer = number | "throw" | "timeout" | "reset" | { status: number; body: string; claim?: boolean };
function io(answers: Answer[], opts: { labelsThrow?: boolean; claim?: boolean } = {}) {
  const posts: string[] = [];
  const labels: string[] = [];
  const fake: LaunchIO = {
    fetch: async (url, init) => {
      posts.push(url === URL_A ? "A" : url === URL_B ? "B" : "?");
      // A worker that ran `job brief` while the POST was still waiting for its answer.
      if (opts.claim) {
        const j = loadJob(JSON.parse(String(init.body)).job_id)!;
        saveJob({ ...j, status: "running", startedAt: "2026-12-01T00:00:00.000Z", heartbeatAt: "2026-12-01T00:00:00.000Z" });
      }
      const a = answers.shift() ?? 200;
      if (a === "throw") throw Object.assign(new Error(`Unable to connect to ${url}: ECONNREFUSED`), { code: "ECONNREFUSED" });
      if (a === "timeout") throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError", code: 23 });
      if (a === "reset") throw Object.assign(new Error("The socket connection was closed unexpectedly."), { code: "ECONNRESET" });
      if (typeof a === "object") return new Response(a.body, { status: a.status });
      return new Response(a === 404 ? '{"error":"hook_not_found"}' : "{}", { status: a });
    },
    editLabels: (repo, n, add, remove = []) => {
      if (opts.labelsThrow && add.length) throw new Error("label edit failed: gh down");
      labels.push(`${repo}#${n} +${add.join(",")} -${remove.join(",")}`);
    },
    ensureLabels: () => null,
  };
  return { fake, posts, labels };
}
const snap = () => ({
  webhookError: state.webhookError ? { ...state.webhookError } : null,
  lastPlannedAt: state.repos["o/c"].lastPlannedAt ?? null,
  plansToday: state.plansByDay[dayKey()] ?? 0,
});
const out: Record<string, unknown> = {};

// 1. A dead webhook: the first launch is refused, so nothing after it is tried.
{
  const t = io([404]);
  const r = await launchAll(cfg, state, [impl("o/a", 1), impl("o/b", 2), plan("o/c")], quota, URL_A, repos, t.fake);
  out.deadWebhook = { result: r, posts: t.posts, labels: t.labels, ...snap() };
}
// 2. A plan launch refused: no plan turn or plan-cap slot is used up. Failures add up.
{
  const t = io([404]);
  const r = await launchAll(cfg, state, [plan("o/c")], quota, URL_A, repos, t.fake);
  out.planRefused = { result: r, posts: t.posts, ...snap() };
}
// 3. A network error is a webhook failure too, and the URL in its message is not kept.
{
  const t = io(["throw"]);
  const r = await launchAll(cfg, state, [impl("o/b", 2)], quota, URL_A, repos, t.fake);
  out.networkError = { result: r, ...snap() };
}
// 4. A label edit that fails before the POST: no worker ran, so it isn't an attempt, and the webhook is not blamed.
{
  const before = state.webhookError?.count;
  const t = io([], { labelsThrow: true });
  const r = await launchAll(cfg, state, [impl("o/b", 3), impl("o/a", 4)], quota, URL_A, repos, t.fake);
  out.labelsFailed = { result: r, posts: t.posts, countBefore: before, ...snap() };
}
// 5. The owner recreated the webhook: a failure there starts a new count.
{
  const t = io([404]);
  await launchAll(cfg, state, [impl("o/a", 5)], quota, URL_B, repos, t.fake);
  out.newUrl = snap();
}
// 6. A successful launch clears the error and uses up the plan turn.
{
  const t = io([200, 200]);
  const r = await launchAll(cfg, state, [impl("o/a", 1), plan("o/c")], quota, URL_B, repos, t.fake);
  out.recovered = { result: r, posts: t.posts, ...snap() };
}
// 7. Attempts: issue o/a#1 had a refused launch (1) and then a real launch, which was attempt 1. A real failure counts.
{
  const real = listJobs().find((j) => j.repo === "o/a" && j.issue === 1 && j.status === "launched")!;
  saveJob({ ...real, status: "failed", finishedAt: new Date().toISOString() });
  const t = io([200]);
  await launchAll(cfg, state, [impl("o/a", 1)], quota, URL_B, repos, t.fake);
  // o/b#3's label edit failed before the POST (4): that one isn't an attempt.
  const t2 = io([200]);
  await launchAll(cfg, state, [impl("o/b", 3)], quota, URL_B, repos, t2.fake);
}
// 8. Error bodies the webhook sent: only the status and a short, safe `error` token are kept.
{
  const BODY = "SECRET-BODY-TEXT";
  const bodies = [
    { status: 502, body: `<html><body>Bad gateway ${BODY}</body></html>` },
    { status: 500, body: JSON.stringify({ error: `x${"y".repeat(64)}` }) }, // too long for a token
    { status: 503, body: JSON.stringify({ error: `bad token ${BODY}` }) }, // not a token
    { status: 500, body: `{"error":"${"z".repeat(5000)}` }, // oversized, not even JSON
    { status: 429, body: JSON.stringify({ error: "rate_limited", detail: BODY }) },
  ];
  out.errorBodies = [];
  for (const [i, b] of bodies.entries()) {
    const t = io([b]);
    await launchAll(cfg, state, [impl("o/c", 20 + i)], quota, URL_B, repos, t.fake);
    (out.errorBodies as unknown[]).push({ webhookError: { status: state.webhookError?.status, message: state.webhookError?.message }, job: listJobs().find((j) => j.issue === 20 + i)!.summary });
  }
}
// 9. No answer after the POST went out (a timeout, a dropped connection): T3 may have started the thread, so the job
// stays launched with its issue labeled, and the reaper settles it. The outage is still recorded.
{
  const countBefore = state.webhookError?.count ?? 0;
  const t = io(["timeout"]);
  const r = await launchAll(cfg, state, [impl("o/a", 30), impl("o/b", 31)], quota, URL_B, repos, t.fake);
  out.timeout = { result: r, posts: t.posts, labels: t.labels, countBefore, job: listJobs().find((j) => j.issue === 30)!, ...snap() };
  const before = snap();
  const t2 = io(["reset"]);
  await launchAll(cfg, state, [plan("o/c")], quota, URL_B, repos, t2.fake);
  out.resetPlan = { before, ...snap(), job: listJobs().filter((j) => j.mode === "plan").at(-1)! };
}
// 10. A worker claimed the job while the POST was waiting, then the POST timed out: the worker's record is left alone.
{
  const t = io(["timeout"], { claim: true });
  await launchAll(cfg, state, [impl("o/a", 32)], quota, URL_B, repos, t.fake);
  out.claimed = { labels: t.labels, job: listJobs().find((j) => j.issue === 32)!, ...snap() };
}
// 11. A worker finishes (writes KICK) during a tick pass in which the webhook refused a launch: no second pass.
// Each pass writes KICK as kick() does, right away: tick() reads the kick's time from its contents, not its mtime.
{
  const t = io([404, 404, 404]);
  let passes = 0;
  await tick({}, async () => {
    passes++;
    writeFileSync(PATHS.kick, new Date().toISOString());
    const r = await launchAll(cfg, state, [impl("o/a", 40)], quota, URL_B, repos, t.fake);
    return r.held >= 0;
  }, NO_T3_PRUNE);
  // The same kick after a pass without a webhook failure still refills the slot with another pass (up to 3).
  let okPasses = 0;
  await tick({}, async () => {
    okPasses++;
    writeFileSync(PATHS.kick, new Date().toISOString());
    return false;
  }, NO_T3_PRUNE);
  out.kickAfterRefusal = { passes, posts: t.posts, okPasses, lockLeft: existsSync(PATHS.tickLock) };
}
// 12. A task follow-up (the issue still has agent:review) adds agent:working and removes agent:review in one edit; a
// plain task makes the same edit as any launch. A follow-up whose webhook is refused only loses agent:working again.
{
  const task = (repo: string, issue: number, followUp?: boolean): Launch =>
    ({ mode: "task", repo, issue, title: `t${issue}`, reason: followUp ? "follow-up on agent PR" : "owner-approved issue", ...(followUp ? { followUp } : {}) });
  const t = io([200, 200]);
  await launchAll(cfg, state, [task("o/a", 50, true), task("o/b", 51)], quota, URL_B, repos, t.fake);
  const t2 = io([404]);
  await launchAll(cfg, state, [task("o/c", 52, true)], quota, URL_B, repos, t2.fake);
  out.followUp = { labels: t.labels, refusedLabels: t2.labels, notes: listJobs().filter((j) => j.issue === 50).map((j) => j.notes[0]) };
}
// 13. o/d's label setup fails (a gh blip): its launch fails before any label edit or POST, isn't an attempt, and records
// no labelsVersion; the next launch in the list still goes. The next launch on o/d sets the labels up again and records it.
{
  const setups: string[] = [];
  const t = io([200]);
  t.fake.ensureLabels = (r) => (setups.push(r), "agent:ready: HTTP 403: You have exceeded a secondary rate limit");
  const result = await launchAll(cfg, state, [impl("o/d", 60), impl("o/a", 61)], quota, URL_B, repos, t.fake);
  const versionAfterFail = state.repos["o/d"]?.labelsVersion ?? null;
  const t2 = io([200]);
  t2.fake.ensureLabels = (r) => (setups.push(r), null);
  const retry = await launchAll(cfg, state, [impl("o/d", 60)], quota, URL_B, repos, t2.fake);
  // Set up now, so a later launch doesn't do it again.
  await launchAll(cfg, state, [impl("o/d", 62)], quota, URL_B, repos, t2.fake);
  out.setupFailed = {
    result, posts: t.posts, labels: t.labels, versionAfterFail, retry, retryPosts: t2.posts, retryLabels: t2.labels, setups,
    versionAfterRetry: state.repos["o/d"]?.labelsVersion ?? null,
  };
}
// 14. The label edit fails once, the next launch works, and its worker fails: that is attempt 1, so finish() leaves the
// issue retryable. The next real failure is attempt 2, the cap.
{
  const calls: string[] = [];
  const finishIO: FinishIO = {
    editLabels: (repo, n, add, remove = []) => void calls.push(`${repo}#${n} +${add.join(",")} -${remove.join(",")}`),
    comment: (_repo, _n, body) => void calls.push(`comment ${body}`),
    removeWorkspace: () => {},
    kick: () => {},
    settleDecisions: () => ({ handled: [], left: [] }),
    reconcileVision: () => {},
    issueView: () => null,
    viewIssue: () => null,
    prsForHead: () => [],
  };
  const l = impl("o/a", 70);
  // What the record says about labels while the edit runs, and when the POST goes out.
  const pending: Record<string, boolean> = {};
  const seen = io([200]);
  const { editLabels, fetch } = seen.fake;
  const read = () => listJobs().find((x) => x.issue === 71)!.labelsPending ?? false;
  seen.fake.editLabels = (...a) => ((pending.atEdit = read()), editLabels(...a));
  seen.fake.fetch = (...a) => ((pending.atPost = read()), fetch(...a));
  await launchAll(cfg, state, [impl("o/b", 71)], quota, URL_B, repos, seen.fake);
  const attempts = () => failedAttempts(listJobs(), "o/a", 70);
  const label = io([], { labelsThrow: true });
  await launchAll(cfg, state, [l], quota, URL_B, repos, label.fake);
  const afterLabelFailure = attempts();
  const runs: { attempt: number; failed: number; calls: string[] }[] = [];
  for (let i = 0; i < 2; i++) {
    await launchAll(cfg, state, [l], quota, URL_B, repos, io([200]).fake);
    const j = listJobs().find((x) => x.issue === 70 && x.status === "launched")!;
    saveJob({ ...j, status: "running" });
    finish(j.id, "failed", "tests broke", { ...cfg, maxAttempts: 2 }, [], [], finishIO);
    runs.push({ attempt: j.attempt, failed: attempts(), calls: calls.splice(0) });
  }
  out.pending = { ...pending, left: listJobs().filter((x) => "labelsPending" in x).map((x) => x.id) };
  // The write that clears labelsPending fails (a directory is in the way of its temp file): the launch goes on.
  const blocked = io([200]);
  const real = { ...blocked.fake };
  let tmp = "";
  blocked.fake.editLabels = (...a) => {
    tmp = join(PATHS.jobs, `${listJobs().find((x) => x.issue === 72)!.id}.json.tmp-${process.pid}`);
    mkdirSync(tmp);
    real.editLabels(...a);
  };
  blocked.fake.fetch = (...a) => (rmSync(tmp, { recursive: true }), real.fetch(...a));
  const result = await launchAll(cfg, state, [impl("o/b", 72), impl("o/a", 73)], quota, URL_B, repos, blocked.fake);
  out.blockedWrite = { result, posts: blocked.posts, job: listJobs().find((x) => x.issue === 72)! };
  out.labelThenWorker = { cleanup: label.labels, afterLabelFailure, runs };
}
out.jobs = listJobs().map((j) => ({ issue: j.issue, mode: j.mode, status: j.status, attempt: j.attempt, launchFailed: j.launchFailed ?? false, labelStepFailed: j.labelStepFailed ?? null, summary: j.summary ?? "" }));
out.stored = [
  ...listJobs().map((j) => JSON.stringify(j)),
  JSON.stringify(state),
  existsSync(join(PATHS.logs, "pump.log")) ? readFileSync(join(PATHS.logs, "pump.log"), "utf8") : "",
].join("\n");
console.log(JSON.stringify(out));
