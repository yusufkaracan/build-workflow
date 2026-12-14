import { describe, expect, test } from "bun:test";
import type { Config } from "../src/config";
import { run } from "../src/sh";
import { PR_VIEW_MAX_FAILURES, PR_WAIT_POLL_MS, prWait, type PrWaitIO } from "../src/prwait";

// prWait's loop through its IO seam: a fake clock that sleep() moves forward, scripted `gh pr view` answers, no real sleeps.
const OWNER = "owner";
const T0 = Date.parse("2026-12-05T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const cfg = (timeoutMinutes = 60) =>
  ({ owners: [OWNER], prWait: { timeoutMinutes, minWaitMinutes: 0, settleMinutes: 0, maxRounds: 3 } }) as unknown as Config;

const view = (over: any = {}) => ({
  state: "OPEN",
  url: "https://github.com/o/r/pull/7",
  headRefOid: "abc1234def",
  reviewRequests: [],
  reviews: [],
  comments: [],
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: iso(T0 - 3_600_000), completedAt: iso(T0 - 3_500_000) }],
  commits: [{ committedDate: iso(T0 - 3_600_000) }],
  ...over,
});
const pendingReview = () => view({ reviewRequests: [{ login: "copilot-pull-request-reviewer" }] });
const fail = (stderr = "GraphQL: Could not resolve to a PullRequest with the number of 73. (repository.pullRequest)") => ({ code: 1, stdout: "", stderr });

type Answer = ReturnType<typeof fail> | any;
/** `views` answers each `gh pr view` in turn (the last one repeats): a view object, or a failed run. `inlines` answers each
 *  inline-comments `gh api` call the same way: an array of comments, raw stdout (a string), or a failed run. Default: none. */
function harness(views: Answer[], opts: { beats?: boolean[]; notStarted?: string[] | null; inlines?: Answer[] } = {}) {
  let clock = T0;
  const calls: string[] = [];
  const printed: any[] = [];
  let v = 0;
  let n = 0;
  let b = 0;
  let ciLookups = 0;
  let ciRecords = 0;
  const io: PrWaitIO = {
    run: (cmd) => {
      if (cmd[1] === "pr" && cmd[2] === "view") {
        calls.push("view");
        const ans = views[Math.min(v++, views.length - 1)];
        return ans && typeof ans.code === "number" ? ans : { code: 0, stdout: JSON.stringify(ans), stderr: "" };
      }
      calls.push("api");
      if (!opts.inlines) return { code: 0, stdout: "", stderr: "" };
      const ans = opts.inlines[Math.min(n++, opts.inlines.length - 1)];
      if (typeof ans === "string") return { code: 0, stdout: ans, stderr: "" };
      return Array.isArray(ans) ? { code: 0, stdout: ans.map((c) => JSON.stringify(c)).join("\n"), stderr: "" } : ans;
    },
    sleep: async (ms) => {
      calls.push("sleep");
      clock += ms;
    },
    now: () => clock,
    beat: () => {
      calls.push("beat");
      const ok = opts.beats ? opts.beats[Math.min(b++, opts.beats.length - 1)] : true;
      return ok ? { ok: true, text: "ok" } : { ok: false, text: "STOP: job j1 is stalled. Stop working and end your turn." };
    },
    fetchNotStarted: () => {
      ciLookups++;
      return opts.notStarted ?? [];
    },
    recordCiBlocked: () => {
      ciRecords++;
    },
    print: (text) => printed.push(JSON.parse(text)),
  };
  return { io, calls, printed, elapsed: () => clock - T0, count: (k: string) => calls.filter((c) => c === k).length, ci: () => ({ lookups: ciLookups, records: ciRecords }) };
}

describe("prWait: gh can't read the PR", () => {
  test("a view that always fails gives up after 5 attempts with exit 5 and the first stderr line, cleaned", async () => {
    const h = harness([fail("HTTP 401: Bad credentials (https://api.github.com/graphql) token=ghp_abcdefghijklmnopqrstuvwxyz\nTry authenticating with:  gh auth login")]);
    expect(await prWait(undefined, "o/r", 73, cfg(), h.io)).toBe(5);
    expect(h.count("view")).toBe(PR_VIEW_MAX_FAILURES);
    expect(h.count("sleep")).toBe(PR_VIEW_MAX_FAILURES - 1);
    expect(h.printed).toHaveLength(1);
    const out = h.printed[0];
    expect(out).toMatchObject({ result: "error", pr: 73, repo: "o/r", attempts: 5 });
    expect(out.detail).toContain("HTTP 401: Bad credentials");
    expect(out.detail).not.toMatch(/https?:\/\/|ghp_|Try authenticating/);
    expect(out.next).toContain("gh pr list --repo o/r --head");
    expect(out.next).toContain("gh auth status");
    expect(out.next).toMatch(/needs-human path\.$/);
  });

  test("a failing view stops at the deadline, before 5 attempts", async () => {
    const h = harness([fail()]);
    expect(await prWait(undefined, "o/r", 73, cfg(1), h.io)).toBe(5);
    // Attempts at 0 s, 45 s and 90 s: the third is past the 60 s deadline.
    expect(h.count("view")).toBe(3);
    expect(h.elapsed()).toBeLessThanOrEqual(60_000 + PR_WAIT_POLL_MS);
    expect(h.printed[0].result).toBe("error");
    expect(h.printed[0].detail).toBe("GraphQL: Could not resolve to a PullRequest with the number of 73. (repository.pullRequest)");
  });

  test("a failed view without stderr still says what failed", async () => {
    const h = harness([{ code: 4, stdout: "", stderr: "" }]);
    expect(await prWait(undefined, "o/r", 73, cfg(), h.io)).toBe(5);
    expect(h.printed[0].detail).toBe("gh pr view exited 4");
  });

  test("two failures then a view go on normally: a success resets the count", async () => {
    // 2 failures, a pending view, then 4 more failures (6 in all, never 5 in a row), then a settled view.
    const h = harness([fail(), fail(), pendingReview(), fail(), fail(), fail(), fail(), view()]);
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(0);
    expect(h.printed[0].result).toBe("complete");
    expect(h.count("view")).toBe(8);
  });

  test("a deadline during failed views after an earlier view reports a stale timeout from that view", async () => {
    const h = harness([pendingReview(), fail()]);
    expect(await prWait(undefined, "o/r", 7, cfg(1), h.io)).toBe(2);
    const out = h.printed[0];
    expect(out).toMatchObject({ result: "timeout", stale: true, lastViewAt: iso(T0), lastReadError: expect.stringContaining("Could not resolve") });
    expect(out.pending[0]).toContain("copilot-pull-request-reviewer");
    expect(out.next).toMatch(/^gh couldn't read the PR at the deadline .* doesn't count as a timeout for continuing without reviewers/);
    expect(h.count("view")).toBe(3);
  });

  test("a stale timeout leaves the ci-blocked record alone", async () => {
    const failing = view({ reviewRequests: [{ login: "copilot-pull-request-reviewer" }], statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/11/job/22", startedAt: iso(T0 - 3_600_000) }] });
    const h = harness([failing, fail()], { notStarted: ["https://github.com/o/r/actions/runs/11/job/22"] });
    expect(await prWait(undefined, "o/r", 7, cfg(1), h.io)).toBe(2);
    expect(h.printed[0]).toMatchObject({ result: "timeout", stale: true, failedChecks: ["test"], notStarted: [] });
    expect(h.ci()).toEqual({ lookups: 0, records: 0 });
  });

  test("a fresh timeout isn't marked stale", async () => {
    const h = harness([pendingReview()]);
    expect(await prWait(undefined, "o/r", 7, cfg(1), h.io)).toBe(2);
    expect(h.printed[0].stale).toBeUndefined();
    expect(h.printed[0].next).toMatch(/^Still pending/);
  });

  test("the 5th failure in a row past the deadline still reports the timeout once a view succeeded", async () => {
    // A view at 0 s, then failures at 45, 90, 135, 180 and 225 s: the 5th lands past the 200 s deadline.
    const h = harness([pendingReview(), fail()]);
    const c = cfg(1);
    c.prWait.timeoutMinutes = 200 / 60;
    expect(await prWait(undefined, "o/r", 7, c, h.io)).toBe(2);
    expect(h.count("view")).toBe(6);
    expect(h.printed[0]).toMatchObject({ result: "timeout", stale: true });
  });
});

describe("prWait: its job was stopped", () => {
  test("a dead job stops pr-wait with exit 6 before it looks at the PR", async () => {
    const h = harness([pendingReview()], { beats: [false] });
    expect(await prWait("j1", "o/r", 7, cfg(), h.io)).toBe(6);
    expect(h.printed).toEqual([{ result: "stopped", detail: "STOP: job j1 is stalled. Stop working and end your turn." }]);
    expect(h.calls).toEqual(["beat"]);
  });

  test("a job that dies mid-wait stops pr-wait with no further gh call or sleep", async () => {
    const h = harness([pendingReview()], { beats: [true, true, false] });
    expect(await prWait("j1", "o/r", 7, cfg(), h.io)).toBe(6);
    expect(h.calls).toEqual(["beat", "view", "api", "sleep", "beat", "view", "api", "sleep", "beat"]);
    expect(h.printed[0].result).toBe("stopped");
  });

  test("without --job nothing beats", async () => {
    const h = harness([view()]);
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(0);
    expect(h.count("beat")).toBe(0);
  });
});

describe("prWait: existing outcomes", () => {
  test("settled with passing checks: 0", async () => {
    const h = harness([pendingReview(), view()], { beats: [true] });
    expect(await prWait("j1", "o/r", 7, cfg(), h.io)).toBe(0);
    expect(h.printed[0]).toMatchObject({ result: "complete", pr: "https://github.com/o/r/pull/7", head: "abc1234" });
    expect(h.count("beat")).toBe(2);
  });

  test("settled with a failing check: 1", async () => {
    const h = harness([view({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", startedAt: iso(T0 - 3_600_000) }] })]);
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(1);
    expect(h.printed[0]).toMatchObject({ result: "complete-with-failures", failedChecks: ["test"] });
  });

  test("a reviewer still pending at the deadline: 2", async () => {
    const h = harness([pendingReview()]);
    expect(await prWait(undefined, "o/r", 7, cfg(2), h.io)).toBe(2);
    expect(h.printed[0].result).toBe("timeout");
    expect(h.elapsed()).toBeGreaterThan(2 * 60_000);
    expect(h.elapsed()).toBeLessThanOrEqual(2 * 60_000 + PR_WAIT_POLL_MS);
  });

  test("a closed PR: 3", async () => {
    const h = harness([view({ state: "MERGED" })]);
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(3);
    expect(h.printed[0].result).toBe("pr-merged");
  });

  test("the only failure is a check GitHub refused to start: 4", async () => {
    const url = "https://github.com/o/r/actions/runs/11/job/22";
    const h = harness(
      [view({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: url, startedAt: iso(T0 - 3_600_000) }] })],
      { notStarted: [url] },
    );
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(4);
    expect(h.printed[0]).toMatchObject({ result: "complete-ci-blocked", notStarted: ["test"], notStartedRuns: [11] });
  });
});

describe("prWait: gh read the PR but not its inline comments", () => {
  const rateLimited = () => fail("gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)");
  const finding = (id = 1) => ({ id, user: { login: "coderabbitai[bot]" }, path: "src/a.ts", line: 3, body: "⚠️ Potential issue: this drops the error", created_at: iso(T0 - 3_000_000), updated_at: iso(T0 - 3_000_000) });

  test("an inline read that always fails never reports complete: exit 5 after 5 polls, with comments-read advice", async () => {
    const h = harness([view()], { inlines: [rateLimited()] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(5);
    expect(h.count("view")).toBe(PR_VIEW_MAX_FAILURES);
    expect(h.count("api")).toBe(PR_VIEW_MAX_FAILURES);
    expect(h.printed).toHaveLength(1);
    const out = h.printed[0];
    expect(out).toMatchObject({ result: "error", pr: 7, repo: "o/r", attempts: 5 });
    expect(out.detail).toBe("gh api repos/o/r/pulls/7/comments: gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)");
    expect(out.next).toContain("not its inline review comments");
    expect(out.next).toContain("rate limit");
    expect(out.next).toContain("gh auth status");
  });

  test("a failing inline read stops at the deadline, before 5 attempts, still as an error", async () => {
    // A view that never settles, so only the deadline can end it; without a complete read there's nothing to report from.
    const h = harness([pendingReview()], { inlines: [rateLimited()] });
    expect(await prWait(undefined, "o/r", 7, cfg(1), h.io)).toBe(5);
    expect(h.count("view")).toBe(3);
    expect(h.printed[0].result).toBe("error");
  });

  test("a failed inline read without stderr still says what failed", async () => {
    const h = harness([view()], { inlines: [{ code: 1, stdout: "", stderr: "" }] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(5);
    expect(h.printed[0].detail).toBe("gh api repos/o/r/pulls/7/comments: exited 1");
  });

  test("one failed inline read then a good one settles normally, with the good read's comments", async () => {
    const h = harness([view()], { inlines: [rateLimited(), [finding(1), finding(2)]] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(0);
    expect(h.count("view")).toBe(2);
    const out = h.printed[0];
    expect(out.result).toBe("complete");
    expect(out.inlineComments).toHaveLength(2);
    expect(out.inlineComments[0]).toMatchObject({ author: "coderabbitai[bot]", path: "src/a.ts", line: 3 });
    expect(out.reviewers).toContain("coderabbitai[bot]");
    expect(out.inlineReadError).toBeUndefined();
  });

  test("failed inline reads and failed views count together toward the cap", async () => {
    // view fails, inline fails, view fails, inline fails, view fails: 5 failed reads in a row.
    const h = harness([fail(), view(), fail(), view(), fail()], { inlines: [rateLimited()] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(5);
    expect(h.count("view")).toBe(5);
    expect(h.printed[0].detail).toContain("Could not resolve");
    expect(h.printed[0].next).toContain("gh pr list --repo o/r --head");
  });

  test("an inline read failing at the deadline after a complete poll reports a stale timeout from that poll", async () => {
    const h = harness([pendingReview(), view()], { inlines: [[finding()], rateLimited()] });
    expect(await prWait(undefined, "o/r", 7, cfg(1), h.io)).toBe(2);
    const out = h.printed[0];
    expect(out).toMatchObject({ result: "timeout", stale: true, lastViewAt: iso(T0), lastReadError: expect.stringContaining("pulls/7/comments: gh: You have exceeded") });
    expect(out.pending[0]).toContain("copilot-pull-request-reviewer");
    expect(out.inlineComments).toHaveLength(1);
    // The stale report leaves the record alone, but the deadline poll's own view was fresh: its CI state is recorded once.
    expect(h.ci()).toEqual({ lookups: 0, records: 1 });
  });

  test("giving up on the comments still records the fresh view's refused checks for the owner's billing alert", async () => {
    const url = "https://github.com/o/r/actions/runs/11/job/22";
    const refused = view({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: url, startedAt: iso(T0 - 3_600_000) }] });
    const records: any[] = [];
    const h = harness([refused], { inlines: [rateLimited()], notStarted: [url] });
    h.io.recordCiBlocked = (_repo, _pr, a) => void records.push(a);
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(5);
    expect(h.printed[0].result).toBe("error");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ notStarted: ["test"], notStartedRuns: [11] });
  });

  test("a fresh view whose comments failed is still recorded when later views fail and pr-wait gives up", async () => {
    const url = "https://github.com/o/r/actions/runs/11/job/22";
    const refused = view({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: url, startedAt: iso(T0 - 3_600_000) }] });
    const records: any[] = [];
    const h = harness([refused, fail()], { inlines: [rateLimited()], notStarted: [url] });
    h.io.recordCiBlocked = (_repo, _pr, a) => void records.push(a);
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(5);
    expect(h.printed[0].detail).toContain("Could not resolve");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ notStarted: ["test"] });
  });

  test("CI is recorded in the poll whose comments failed, and a stopped job does nothing more", async () => {
    const url = "https://github.com/o/r/actions/runs/11/job/22";
    const refused = view({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: url, startedAt: iso(T0 - 3_600_000) }] });
    const records: any[] = [];
    const h = harness([refused], { inlines: [rateLimited()], notStarted: [url], beats: [true, false] });
    h.io.recordCiBlocked = (_repo, _pr, a) => void records.push(a);
    expect(await prWait("j1", "o/r", 7, cfg(), h.io)).toBe(6);
    expect(h.calls).toEqual(["beat", "view", "api", "sleep", "beat"]);
    expect(h.ci().lookups).toBe(1);
    expect(records).toHaveLength(1);
  });

  test("each head is looked up once while its comments keep failing", async () => {
    const url = "https://github.com/o/r/actions/runs/11/job/22";
    const refused = view({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: url, startedAt: iso(T0 - 3_600_000) }] });
    const h = harness([refused], { inlines: [rateLimited()], notStarted: [url] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(5);
    expect(h.ci()).toEqual({ lookups: 1, records: 1 });
  });

  test("CI still running isn't recorded from a poll whose comments failed", async () => {
    const running = view({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS", startedAt: iso(T0 - 60_000) }] });
    const h = harness([running], { inlines: [rateLimited()] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(5);
    expect(h.ci()).toEqual({ lookups: 0, records: 0 });
  });

  test("a PR merged after a poll whose comments failed keeps that poll's CI record", async () => {
    const url = "https://github.com/o/r/actions/runs/11/job/22";
    const rollup = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: url, startedAt: iso(T0 - 3_600_000) }];
    const h = harness([view({ statusCheckRollup: rollup }), view({ state: "MERGED", statusCheckRollup: rollup })], { inlines: [rateLimited(), []], notStarted: [url] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(3);
    expect(h.ci()).toEqual({ lookups: 1, records: 1 });
  });

  test("a complete read after a failed one records only once, from its own report", async () => {
    const h = harness([pendingReview(), view()], { inlines: [rateLimited(), []] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(0);
    expect(h.ci().records).toBe(1);
  });

  test("a refused check on a settled PR still keeps its inline comments in the report", async () => {
    const url = "https://github.com/o/r/actions/runs/11/job/22";
    const refused = view({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: url, startedAt: iso(T0 - 3_600_000) }] });
    const h = harness([refused], { inlines: [[finding()]], notStarted: [url] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(4);
    expect(h.printed[0].result).toBe("complete-ci-blocked");
    expect(h.printed[0].inlineComments).toHaveLength(1);
  });

  test("a line that isn't JSON is a failed read, never thrown", async () => {
    const h = harness([view()], { inlines: [`${JSON.stringify(finding())}\n{"id": 2, "body": "cut off`] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(5);
    expect(h.printed[0]).toMatchObject({ result: "error", detail: "gh api repos/o/r/pulls/7/comments printed a line that isn't JSON" });
  });

  test("a bad line then a good read settles with the good read's comments", async () => {
    const h = harness([view()], { inlines: ["not json", [finding()]] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(0);
    expect(h.printed[0].inlineComments).toHaveLength(1);
  });

  test("a merged PR still reports at once, saying its inline comments couldn't be read", async () => {
    const h = harness([view({ state: "MERGED" })], { inlines: [rateLimited()] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(3);
    expect(h.count("view")).toBe(1);
    const out = h.printed[0];
    expect(out.result).toBe("pr-merged");
    expect(out.inlineComments).toBeNull();
    expect(out.inlineReadError).toContain("pulls/7/comments: gh: You have exceeded");
    expect(out.next).toContain("inline review comments couldn't be read");
  });

  test("a merged PR whose inline read worked reports its comments as before", async () => {
    const h = harness([view({ state: "CLOSED" })], { inlines: [[finding()]] });
    expect(await prWait(undefined, "o/r", 7, cfg(), h.io)).toBe(3);
    expect(h.printed[0]).toMatchObject({ result: "pr-closed", next: "The PR is no longer open." });
    expect(h.printed[0].inlineComments).toHaveLength(1);
    expect(h.printed[0].inlineReadError).toBeUndefined();
  });
});

describe("prWait with a gh that hangs until run() ends it (#143)", () => {
  // A real run() of a command that never answers in time, in place of each `gh` call.
  const hung = () => run(["sleep", "20"], { timeoutMs: 50 });

  test("it beats before every look and gives up after the usual failures, naming the timeout", async () => {
    const h = harness([]);
    const code = await prWait("j1", "o/r", 7, cfg(), { ...h.io, run: (cmd) => (h.io.run(cmd), hung()) });
    expect(code).toBe(5);
    expect(h.count("beat")).toBe(PR_VIEW_MAX_FAILURES);
    expect(h.calls.slice(0, 4)).toEqual(["beat", "view", "sleep", "beat"]);
    expect(h.printed).toEqual([expect.objectContaining({ result: "error", attempts: PR_VIEW_MAX_FAILURES, detail: "timed out after 0.05 s" })]);
  });

  test("it honours STOP between two hung looks", async () => {
    const h = harness([], { beats: [true, false] });
    expect(await prWait("j1", "o/r", 7, cfg(), { ...h.io, run: (cmd) => (h.io.run(cmd), hung()) })).toBe(6);
    expect(h.calls).toEqual(["beat", "view", "sleep", "beat"]);
  });

  test("hanging after a good look, it ends at the deadline with a stale timeout that names the cause", async () => {
    const h = harness([pendingReview()]);
    let views = 0;
    const io = { ...h.io, run: (cmd: string[]) => (cmd[2] === "view" && views++ > 0 ? hung() : h.io.run(cmd)) };
    expect(await prWait("j1", "o/r", 7, cfg(1), io)).toBe(2);
    expect(h.printed).toEqual([expect.objectContaining({ result: "timeout", stale: true, lastReadError: "timed out after 0.05 s" })]);
  });
});
