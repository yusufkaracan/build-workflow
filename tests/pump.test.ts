import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";
import { LABELS_VERSION } from "../src/github";
import { activeWebhookError, describeWebhookError, failedAttempts, recordWebhookFailure, webhookHash, type Job, type State } from "../src/store";

const URL_A = "https://hooks.example.test/secret-token-a";
const URL_B = "https://hooks.example.test/secret-token-b";

describe("attempts", () => {
  const job = (id: string, status: Job["status"], over: Partial<Job> = {}): Job =>
    ({ id, mode: "implement", repo: "o/a", issue: 1, defaultBranch: "main", status, attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true, createdAt: "2026-12-01T00:00:00Z", notes: [], ...over });
  test("failed and stalled runs count; launches that never started a thread, other issues and other outcomes don't", () => {
    const jobs = [
      job("j1", "failed", { launchFailed: true }),
      job("j2", "failed", { launchFailed: true, labelStepFailed: "edit" }),
      job("j3", "stalled", { startedAt: "2026-12-01T00:01:00Z" }),
      job("j4", "failed"),
      job("j5", "done"),
      job("j6", "blocked"),
      job("j7", "failed", { issue: 2 }),
      job("j8", "failed", { repo: "o/b" }),
      job("j9", "stalled"), // T3 took it, but no worker claimed it (#139)
      job("j10", "stalled"),
    ];
    expect(failedAttempts(jobs, "o/a", 1)).toBe(2);
    expect(failedAttempts(jobs.slice(0, 2), "o/a", 1)).toBe(0);
  });
});

describe("webhook error record", () => {
  test("adds up failures on one URL, starts over on a new one, and holds no URL", () => {
    const s: State = { repos: {}, plansByDay: {} };
    recordWebhookFailure(s, URL_A, 404, "hook_not_found", new Date("2026-12-01T06:00:00Z"));
    recordWebhookFailure(s, URL_A, null, "The operation timed out.", new Date("2026-12-01T06:05:00Z"));
    expect(s.webhookError).toEqual({ urlHash: webhookHash(URL_A), status: null, message: "The operation timed out.", since: "2026-12-01T06:00:00.000Z", lastAt: "2026-12-01T06:05:00.000Z", count: 2 });
    expect(JSON.stringify(s)).not.toContain("secret-token");
    expect(webhookHash(URL_A)).toMatch(/^[0-9a-f]{12}$/);
    recordWebhookFailure(s, URL_B, 404, "hook_not_found", new Date("2026-12-01T07:00:00Z"));
    expect(s.webhookError).toMatchObject({ urlHash: webhookHash(URL_B), since: "2026-12-01T07:00:00.000Z", count: 1 });
  });
  test("is active only while the webhook URL file still holds the URL that failed", () => {
    const s: State = { repos: {}, plansByDay: {} };
    expect(activeWebhookError(s, URL_A)).toBeNull();
    recordWebhookFailure(s, URL_A, 404, "hook_not_found", new Date("2026-12-01T06:00:00Z"));
    expect(activeWebhookError(s, URL_A)).toBe(s.webhookError!);
    expect(activeWebhookError(s, URL_B)).toBeNull(); // the owner recreated the webhook
    expect(activeWebhookError(s, null)).toBeNull(); // no URL at all: "not configured" says so instead
  });
  test("reads as status, since when and how many", () => {
    const s: State = { repos: {}, plansByDay: {} };
    recordWebhookFailure(s, URL_A, 404, "hook_not_found", new Date("2026-12-01T06:00:00Z"));
    recordWebhookFailure(s, URL_A, 404, "hook_not_found", new Date("2026-12-01T06:15:00Z"));
    expect(describeWebhookError(s.webhookError!)).toBe("HTTP 404 (hook_not_found) since 2026-12-01 06:00 UTC, 2 failed launch(es)");
    expect(describeWebhookError({ ...s.webhookError!, status: null, message: "The operation timed out." })).toStartWith("The operation timed out. since");
  });
});

// The launch path writes jobs, state and pump.log, so it runs in its own process on a scratch state folder.
describe("launching through the webhook", () => {
  let out: Record<string, any>;
  type JobOut = { issue?: number; mode: string; status: string; attempt: number; launchFailed: boolean; labelStepFailed: string | null; summary: string };
  const jobsFor = (issue: number | undefined, mode = "implement"): JobOut[] => out.jobs.filter((j: JobOut) => j.issue === issue && j.mode === mode);
  beforeAll(() => {
    const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "pump-launch.ts")], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "pump-test-")) }, stdout: "pipe", stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    out = JSON.parse(p.stdout.toString());
  });

  test("stops at the first refused launch: no more POSTs or label edits that tick", () => {
    expect(out.deadWebhook.posts).toEqual(["A"]);
    expect(out.deadWebhook.result).toEqual({ launched: 0, held: 2 });
    expect(out.deadWebhook.labels).toEqual(["o/a#1 +agent:working -", "o/a#1 + -agent:working"]);
    expect(out.deadWebhook.webhookError).toMatchObject({ status: 404, message: "hook_not_found", count: 1 });
  });
  test("a refused plan launch uses up neither the repo's plan turn nor the daily plan cap", () => {
    expect(out.planRefused).toMatchObject({ posts: ["A"], lastPlannedAt: null, plansToday: 0 });
    expect(out.planRefused.webhookError.count).toBe(2);
    expect(out.planRefused.webhookError.since).toBe(out.deadWebhook.webhookError.since);
  });
  test("a refused connection counts as a refusal (nothing was sent), without the URL", () => {
    expect(out.networkError.result.held).toBe(0);
    expect(out.networkError.webhookError).toMatchObject({ status: null, message: "Unable to connect to <webhook>: ECONNREFUSED", count: 3 });
  });
  test("a failure before the POST is not blamed on the webhook, isn't an attempt, and doesn't stop the tick", () => {
    expect(out.labelsFailed.result).toEqual({ launched: 0, held: -1 });
    expect(out.labelsFailed.webhookError.count).toBe(out.labelsFailed.countBefore);
    for (const issue of [3, 4]) expect(jobsFor(issue)[0]).toMatchObject({ status: "failed", launchFailed: true, labelStepFailed: "edit", summary: "launch failed: label edit failed: gh down" });
  });
  test("a recreated webhook starts a new count; a successful launch clears the error and takes the plan turn", () => {
    expect(out.newUrl.webhookError).toMatchObject({ count: 1 });
    expect(out.newUrl.webhookError.urlHash).not.toBe(out.deadWebhook.webhookError.urlHash);
    expect(out.recovered).toMatchObject({ result: { launched: 2, held: -1 }, posts: ["B", "B"], webhookError: null, plansToday: 1 });
    expect(out.recovered.lastPlannedAt).toBeString();
  });
  test("refused launches are marked and never count as attempts; real failures do", () => {
    const a1 = jobsFor(1);
    expect(a1.filter((j) => j.launchFailed)).toHaveLength(1);
    // After the refused launch, the first real launch was attempt 1; it then failed, so the next is attempt 2.
    expect(a1.filter((j) => !j.launchFailed).map((j) => j.attempt).sort()).toEqual([1, 2]);
    expect(jobsFor(2)).toEqual([expect.objectContaining({ launchFailed: true, labelStepFailed: null, attempt: 1 })]);
    expect(jobsFor(3).map((j) => j.attempt).sort()).toEqual([1, 1]); // its pre-POST failure didn't count
    // The refused plan launch is exempt; the accepted one and the unanswered one are not.
    expect(jobsFor(undefined, "plan").map((j) => j.launchFailed).sort()).toEqual([false, false, true]);
  });
  test("a refusal keeps only the HTTP status and a short, safe error token from the body", () => {
    expect(out.errorBodies).toEqual([
      { webhookError: { status: 502, message: "" }, job: "launch failed: webhook HTTP 502" },
      { webhookError: { status: 500, message: "" }, job: "launch failed: webhook HTTP 500" },
      { webhookError: { status: 503, message: "" }, job: "launch failed: webhook HTTP 503" },
      { webhookError: { status: 500, message: "" }, job: "launch failed: webhook HTTP 500" },
      { webhookError: { status: 429, message: "rate_limited" }, job: "launch failed: webhook HTTP 429: rate_limited" },
    ]);
    expect(out.stored).not.toContain("SECRET-BODY-TEXT");
    expect(out.stored).not.toContain("zzzz");
    expect(out.stored).not.toContain("yyyy");
  });
  test("a timeout after the POST leaves the job launched and labeled for the reaper, and still records the outage", () => {
    expect(out.timeout.result).toEqual({ launched: 0, held: 1 }); // the next launch waits for the next tick
    expect(out.timeout.posts).toEqual(["B"]);
    expect(out.timeout.labels).toEqual(["o/a#30 +agent:working -"]); // never removed
    expect(out.timeout.job).toMatchObject({ status: "launched", attempt: 1 });
    expect(out.timeout.job.launchFailed).toBeUndefined();
    expect(out.timeout.job.finishedAt).toBeUndefined();
    expect(out.timeout.webhookError).toMatchObject({ status: null, message: "The operation timed out.", count: out.timeout.countBefore + 1 });
  });
  test("an unanswered plan launch is not exempt: it takes the plan turn and a slot of the daily cap", () => {
    expect(out.resetPlan.job).toMatchObject({ status: "launched" });
    expect(out.resetPlan.job.launchFailed).toBeUndefined();
    expect(out.resetPlan.plansToday).toBe(out.resetPlan.before.plansToday + 1);
    expect(out.resetPlan.lastPlannedAt).not.toBe(out.resetPlan.before.lastPlannedAt);
    expect(out.resetPlan.webhookError).toMatchObject({ status: null, message: "The socket connection was closed unexpectedly." });
  });
  test("a task follow-up swaps agent:review for agent:working in one label edit; a plain task's edit is unchanged", () => {
    expect(out.followUp.labels).toEqual(["o/a#50 +agent:working -agent:review", "o/b#51 +agent:working -"]);
    expect(out.followUp.refusedLabels).toEqual(["o/c#52 +agent:working -agent:review", "o/c#52 + -agent:working"]);
    expect(out.followUp.notes[0]).toContain("launched: follow-up on agent PR");
  });
  test("a job its worker claimed during an unanswered POST is left exactly as the worker wrote it", () => {
    expect(out.claimed.job).toMatchObject({ status: "running", startedAt: "2026-12-01T00:00:00.000Z", heartbeatAt: "2026-12-01T00:00:00.000Z" });
    expect(out.claimed.job.launchFailed).toBeUndefined();
    expect(out.claimed.job.summary).toBeUndefined();
    expect(out.claimed.labels).toEqual(["o/a#32 +agent:working -"]);
    expect(out.claimed.webhookError).toMatchObject({ status: null, message: "The operation timed out." });
  });
  test("a kick during a pass whose launch the webhook refused doesn't start another pass: one tick, one POST", () => {
    expect(out.kickAfterRefusal).toEqual({ passes: 1, posts: ["B"], okPasses: 3, lockLeft: false });
  });
  test("a failed label setup fails the launch before any label edit or POST, isn't an attempt, and records no labelsVersion", () => {
    const o = out.setupFailed;
    expect(o.result).toEqual({ launched: 1, held: -1 }); // o/a#61 still launched
    expect(o.posts).toEqual(["B"]);
    expect(o.labels).toEqual(["o/a#61 +agent:working -"]); // nothing on o/d#60, not even a cleanup
    expect(o.versionAfterFail).toBeNull();
    expect(jobsFor(60).find((j) => j.status === "failed")).toMatchObject({ launchFailed: true, labelStepFailed: "setup", attempt: 1, summary: "launch failed: label setup on o/d failed: agent:ready: HTTP 403: You have exceeded a secondary rate limit" });
  });
  test("the next launch there retries the setup, records labelsVersion once it works, and is still attempt 1", () => {
    const o = out.setupFailed;
    expect(o.retry).toEqual({ launched: 1, held: -1 });
    expect(o.retryLabels).toEqual(["o/d#60 +agent:working -", "o/d#62 +agent:working -"]);
    expect(o.setups).toEqual(["o/d", "o/d"]); // not again for o/d#62
    expect(o.versionAfterRetry).toBe(LABELS_VERSION);
    expect(jobsFor(60).map((j) => [j.status, j.attempt, j.launchFailed]).sort()).toEqual([["failed", 1, true], ["launched", 1, false]]);
  });
  test("a failed label edit, then one worker failure: the issue stays retryable; only a second worker failure caps it", () => {
    const o = out.labelThenWorker;
    expect(o.cleanup).toEqual(["o/a#70 + -agent:working"]);
    expect(o.afterLabelFailure).toBe(0);
    expect(o.runs[0]).toEqual({ attempt: 1, failed: 1, calls: ["o/a#70 + -agent:working"] }); // no agent:needs-human, no comment
    expect(o.runs[1]).toMatchObject({ attempt: 2, failed: 2 });
    expect(o.runs[1].calls[0]).toBe("o/a#70 +agent:needs-human -agent:working");
    expect(o.runs[1].calls[1]).toContain("That was attempt 2 of 2");
  });
  test("a record marks its label edit as pending only until the edit's outcome is known", () => {
    expect(out.pending).toEqual({ atEdit: true, atPost: false, left: [] }); // left: after successes and failures alike
  });
  test("a failed write of that outcome doesn't stop the launch or the ones after it", () => {
    expect(out.blockedWrite).toMatchObject({ result: { launched: 2, held: -1 }, posts: ["B", "B"], job: { status: "launched", labelsPending: true } });
    expect(out.stored).toContain("couldn't record that its label edit went through");
  });
  test("no webhook URL is stored or logged", () => {
    expect(out.stored).toContain("hook_not_found"); // the log and the jobs were captured
    expect(out.stored).not.toContain("secret-token");
    expect(out.stored).not.toContain("hooks.example.test");
  });
});
