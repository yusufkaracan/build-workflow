import { describe, expect, test } from "bun:test";
import { faultLines } from "../src/digest";
import {
  codexReviewErrorText, DECISION_RETRY_MINUTES, firstErrorLine, faultsFrom, pipelineFaults, shellPath, TICK_ERROR_MAX, trackDecisionFailure, trackDigest, trackQuotaUnknown, trackStuckWorktrees, trackCodexReview, trackTickFailure, trackUpkeep,
  type FaultInput,
} from "../src/faults";
import type { CodexReviewFailure, DecisionFailure, Job, State, StuckWorktree, TickFailure, UpkeepFailure } from "../src/store";

const NOW = Date.parse("2026-12-03T09:00:00Z");
const minAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const job = (id: string, status: Job["status"], finishedMinAgo: number, over: Partial<Job> = {}): Job => ({
  id, mode: "implement", repo: "o/a", issue: 1, defaultBranch: "main", status, attempt: 1, quotaState: "normal", teamAllowed: false,
  codexReview: true, createdAt: minAgo(finishedMinAgo + 60), startedAt: minAgo(finishedMinAgo + 59), finishedAt: minAgo(finishedMinAgo), notes: [], ...over,
});
const healthy: FaultInput = { now: NOW, statusAt: minAgo(5), jobs: [job("j-done", "done", 30), job("j-stall", "stalled", 60, { summary: "no heartbeat for 45 min" })] };
const kinds = (inp: Partial<FaultInput>) => pipelineFaults({ ...healthy, ...inp }).map((f) => f.kind);

describe("pipelineFaults", () => {
  test("a healthy pipeline has none", () => {
    expect(pipelineFaults(healthy)).toEqual([]);
  });

  test("pump-not-ticking: only past 3 timer intervals (30 min), or with no recorded run", () => {
    expect(kinds({ statusAt: minAgo(29) })).toEqual([]);
    expect(kinds({ statusAt: minAgo(31) })).toEqual(["pump-not-ticking"]);
    expect(kinds({ statusAt: null })).toEqual(["pump-not-ticking"]);
    expect(kinds({ statusAt: "garbage" })).toEqual(["pump-not-ticking"]);
    const [f] = pipelineFaults({ ...healthy, statusAt: minAgo(185) });
    expect(f).toMatchObject({ since: minAgo(185), action: "Check `systemctl --user status agent-pump.timer` and `~/.agent-workflow/logs/pump.log`" });
    expect(f.detail).toContain("finished 3h ago (2026-12-03 05:55 UTC)");
    expect("since" in pipelineFaults({ ...healthy, statusAt: undefined })[0]).toBe(false);
  });

  describe("tick-failing", () => {
    const RATE = "gh search issues --owner octo --label agent:ready failed (1): HTTP 403: You have exceeded a secondary rate limit";
    const tf = (count: number, sinceMin: number, lastMin = 0, error = RATE): TickFailure => ({ since: minAgo(sinceMin), lastAt: minAgo(lastMin), count, error });

    test("only at 3 failures in a row, or once they've gone on for 30 min", () => {
      expect(kinds({ tickFailure: tf(1, 0) })).toEqual([]);
      expect(kinds({ tickFailure: tf(2, 29, 1) })).toEqual([]);
      expect(kinds({ tickFailure: tf(3, 2) })).toEqual(["tick-failing"]);
      expect(kinds({ tickFailure: tf(1, 30) })).toEqual(["tick-failing"]);
      expect(kinds({ tickFailure: tf(2, 45, 5) })).toEqual(["tick-failing"]);
      expect(kinds({ tickFailure: { ...tf(5, 10), since: "garbage" } })).toEqual([]);
      expect(kinds({ tickFailure: undefined })).toEqual([]);
    });

    test("names the error, since when and how many", () => {
      const [f] = pipelineFaults({ ...healthy, tickFailure: tf(4, 40, 10) });
      expect(f).toMatchObject({ kind: "tick-failing", title: "The pump's ticks are failing", since: minAgo(40) });
      expect(f.detail).toBe(`4 tick(s) in a row failed since 2026-12-03 08:20 UTC, the last at 2026-12-03 08:50 UTC: ${RATE}; meanwhile no jobs are launched`);
    });

    test("an action per cause: rate limit, gh auth, anything else", () => {
      const action = (error: string) => pipelineFaults({ ...healthy, tickFailure: tf(3, 5, 0, error) })[0].action;
      expect(action(RATE)).toBe("GitHub is rate-limiting the pump's `gh` calls; it retries every tick, and this usually clears within minutes. If it doesn't, check `gh api rate_limit`");
      expect(action("gh: API rate limit exceeded for user ID 1")).toStartWith("GitHub is rate-limiting");
      for (const auth of ["gh api graphql failed (1): HTTP 401: Bad credentials", "gh: authentication required", "To get started with GitHub CLI, please run:  gh auth login"])
        expect(action(auth)).toBe("Run `gh auth status`, then `gh auth login` if its token is expired or revoked");
      expect(action("ENOENT: no such file or directory, open 'config.json'")).toBe("See `~/.agent-workflow/logs/pump.log` for the failing step");
      expect(action("")).toBe("See `~/.agent-workflow/logs/pump.log` for the failing step");
    });

    test("stands in for pump-not-ticking while the failures are recent; once they're old too, both show", () => {
      const stale = minAgo(60);
      expect(kinds({ statusAt: stale, tickFailure: tf(6, 60, 5) })).toEqual(["tick-failing"]);
      expect(kinds({ statusAt: stale, tickFailure: tf(6, 60, 30) })).toEqual(["tick-failing"]);
      expect(kinds({ statusAt: minAgo(120), tickFailure: tf(6, 120, 31) })).toEqual(["pump-not-ticking", "tick-failing"]);
      expect(kinds({ statusAt: null, tickFailure: tf(3, 5) })).toEqual(["tick-failing"]);
      // Below the threshold it isn't a fault yet, so it hides nothing.
      expect(kinds({ statusAt: stale, tickFailure: tf(1, 1, 1) })).toEqual(["pump-not-ticking"]);
    });

    test("no URLs, and at most TICK_ERROR_MAX chars of the error", () => {
      const long = `gh failed: HTTP 403: secondary rate limit https://api.github.com/search?q=secret request ID ${"A1B2:".repeat(200)}`;
      const [f] = pipelineFaults({ ...healthy, tickFailure: tf(3, 5, 0, long) });
      expect(JSON.stringify(f)).not.toContain("://");
      expect(JSON.stringify(f)).not.toContain("secret");
      expect(f.detail).toContain("<url>");
      const kept = `gh failed: HTTP 403: secondary rate limit <url> request ID ${"A1B2:".repeat(200)}`.slice(0, TICK_ERROR_MAX);
      expect(f.detail).toContain(`: ${kept}; meanwhile`);
    });
  });

  test("quota-unknown: only once unknown for an hour, with the reading's reason", () => {
    expect(kinds({ quotaUnknownSince: minAgo(59) })).toEqual([]);
    expect(kinds({ quotaUnknownSince: minAgo(61) })).toEqual(["quota-unknown"]);
    expect(kinds({ quotaUnknownSince: undefined })).toEqual([]);
    const [f] = pipelineFaults({ ...healthy, quotaUnknownSince: minAgo(120), quotaDetail: "Claude quota reading is stale" });
    expect(f).toMatchObject({ kind: "quota-unknown", since: minAgo(120) });
    expect(f.detail).toStartWith("Unknown since 2026-12-03 07:00 UTC (Claude quota reading is stale)");
  });

  test("repeated-stalls: 2 or more stalled jobs in the window, with ids, repos and reasons", () => {
    const second = job("j-stall-2", "stalled", 300, { repo: "o/b", issue: 7, summary: "no heartbeat for 60 min" });
    expect(kinds({})).toEqual([]); // 1 stall
    expect(kinds({ jobs: [...healthy.jobs, second] })).toEqual(["repeated-stalls"]);
    expect(kinds({ jobs: [...healthy.jobs, job("j-old", "stalled", 25 * 60)] })).toEqual([]); // outside 24h
    expect(kinds({ jobs: [...healthy.jobs, job("j-old", "stalled", 25 * 60)], windowHours: 48 })).toEqual(["repeated-stalls"]);
    expect(kinds({ jobs: [...healthy.jobs, job("j-fail", "failed", 10)] })).toEqual([]); // failed isn't stalled
    const [f] = pipelineFaults({ ...healthy, jobs: [...healthy.jobs, second] });
    expect(f).toMatchObject({ title: "2 jobs stalled in the last 24h", since: minAgo(300) });
    expect(f.detail).toBe("j-stall-2 (o/b#7): no heartbeat for 60 min; j-stall (o/a#1): no heartbeat for 45 min");
  });

  test("workers-not-starting: from 2 launches in a row no worker claimed, with the count, since when, the next probe and what to do (#139)", () => {
    // Launched 60 min before they ended. The last names an excluded repo and a URL; neither may show.
    const never = (m: number, over: Partial<Job> = {}) => job(`n-${m}`, "stalled", m, { startedAt: undefined, summary: "see https://hooks.example.test/secret-token", ...over });
    const two = [never(30), never(10, { repo: "x/excluded" })];
    expect(kinds({ jobs: [never(10)] })).toEqual([]);
    const fault = {
      kind: "workers-not-starting",
      title: "The last 2 launches never started a worker in T3",
      detail: "None of the 2 launches since 2026-12-03 07:30 UTC started a worker; they don't count as attempts, and the pump now launches one job at a time as a probe; the next is due at 2026-12-03 09:20 UTC",
      action: 'Open the newest "Agent job" thread in T3 to see why it didn\'t start; if its model is gone or there is no such thread, recreate the webhook with `t3/recreate-agent-job.md`',
      since: minAgo(90),
    };
    const fs = pipelineFaults({ ...healthy, jobs: two, excluded: (r) => r === "x/excluded" });
    expect(fs).toEqual([fault] as typeof fs); // not repeated-stalls too
    expect(JSON.stringify(fs)).not.toMatch(/:\/\/|excluded/);
    expect(faultLines(fs)[0]).toStartWith("- 🛠 **Pipeline: The last 2 launches never started a worker in T3.**");
    const detail = (jobs: Job[], now = NOW) => pipelineFaults({ ...healthy, now, statusAt: new Date(now).toISOString(), jobs })[0]!.detail;
    expect(detail(two, NOW + 20 * 60_000)).toEndWith("the next goes out on the next run that has a job to launch");
    expect(detail([...two, job("probe", "launched", 0, { createdAt: minAgo(2), startedAt: undefined, finishedAt: undefined })])).toEndWith("one is out now, waiting for its worker to start");
    // It lasts past the stall window, until a worker claims a job; what a worker had started stays with repeated-stalls.
    expect(kinds({ jobs: [never(60 * 60), never(50 * 60)] })).toEqual(["workers-not-starting"]);
    expect(kinds({ jobs: [...two, job("claimed", "running", 0, { createdAt: minAgo(5), startedAt: minAgo(4), finishedAt: undefined })] })).toEqual([]);
    expect(kinds({ jobs: [job("s1", "stalled", 300), job("s2", "stalled", 290), ...two] })).toEqual(["workers-not-starting", "repeated-stalls"]);
    expect(kinds({ jobs: [...healthy.jobs, never(20), never(10)] })).toEqual(["workers-not-starting"]); // plus 1 real stall, before them
  });

  test("leftover-worktrees: only once a path has been stuck for an hour; names job ids and error codes, not home paths", () => {
    const home = "/home/someone";
    const w = (id: string, m: number, error = "EACCES", dir = id): StuckWorktree => ({ path: `${home}/.agent-workflow/worktrees/${dir}`, jobId: id, error, since: minAgo(m) });
    const kinds = (inp: Partial<FaultInput>) => pipelineFaults({ ...healthy, home, ...inp }).map((f) => f.kind);
    const faults = (inp: Partial<FaultInput>) => pipelineFaults({ ...healthy, home, ...inp });
    expect(kinds({ stuckWorktrees: [w("j1", 59)] })).toEqual([]);
    expect(kinds({ stuckWorktrees: [] })).toEqual([]);
    expect(kinds({ stuckWorktrees: [w("j1", 60)] })).toEqual(["leftover-worktrees"]);
    expect(kinds({ stuckWorktrees: [{ ...w("j1", 90), since: "garbage" }] })).toEqual([]);
    const [one] = faults({ stuckWorktrees: [w("j1", 90), w("j2", 30)] });
    expect(one).toEqual({
      kind: "leftover-worktrees",
      title: "A finished job's worktree can't be deleted",
      detail: "j1: EACCES; the pump retries every tick, since 2026-12-03 07:30 UTC",
      action: 'Run `sudo chown -R "$USER" ~/.agent-workflow/worktrees/j1`; the next tick removes it',
      since: minAgo(90),
    });
    const [two] = faults({ stuckWorktrees: [w("j2", 61, "EPERM"), w("j1", 120, "EACCES", "j1-sync")] });
    expect(two.title).toBe("2 finished jobs' worktrees can't be deleted");
    expect(two.detail).toBe("j1 (stack sync): EACCES; j2: EPERM; the pump retries every tick, since 2026-12-03 07:00 UTC");
    expect(two.action).toBe('Run `sudo chown -R "$USER" ~/.agent-workflow/worktrees/j1-sync ~/.agent-workflow/worktrees/j2`; the next tick removes them');
    expect(two.since).toBe(minAgo(120));
    expect(JSON.stringify([one, two])).not.toContain("/home/");
    const many = faults({ stuckWorktrees: [1, 2, 3, 4, 5, 6, 7].map((n) => w(`j${n}`, 60 + n)) })[0];
    expect(many.detail).toContain("; and 2 more;");
    // A custom AGENT_HOME: the command names the directory that is actually stuck.
    const custom = faults({ stuckWorktrees: [{ path: "/srv/agents/worktrees/j1", jobId: "j1", error: "EACCES", since: minAgo(90) }] })[0];
    expect(custom.action).toBe('Run `sudo chown -R "$USER" /srv/agents/worktrees/j1`; the next tick removes it');
  });

  test("shellPath: ~ for the home folder, quoting only when needed", () => {
    expect(shellPath("/home/u/.agent-workflow/worktrees/j1", "/home/u")).toBe("~/.agent-workflow/worktrees/j1");
    expect(shellPath("/home/u/.agent-workflow/worktrees/j1", "/home/u/")).toBe("~/.agent-workflow/worktrees/j1");
    expect(shellPath("/home/user2/w/j1", "/home/u")).toBe("/home/user2/w/j1");
    expect(shellPath("/home/u/my state/it's", "/home/u")).toBe(`~/'my state/it'\\''s'`);
    expect(shellPath("/srv/a b", "/home/u")).toBe("'/srv/a b'");
  });

  test("lists every fault at once, pump first, and keeps URLs out", () => {
    const fs = pipelineFaults({
      now: NOW, statusAt: minAgo(60), quotaUnknownSince: minAgo(90), quotaDetail: "quota dashboard unreachable (http://127.0.0.1:8787/api/quota?k=secret refused)",
      jobs: [job("a1", "stalled", 10, { summary: "see https://hooks.example.test/secret-token" }), job("a2", "stalled", 20)],
    });
    expect(fs.map((f) => f.kind)).toEqual(["pump-not-ticking", "quota-unknown", "repeated-stalls"]);
    const text = JSON.stringify(fs);
    expect(text).not.toContain("secret");
    expect(text).not.toContain("://");
    expect(text).toContain("<url>");
  });
});

describe("launch-failing", () => {
  /** A launch `m` minutes ago that failed on GitHub labels. */
  const bad = (m: number, over: Partial<Job> = {}) =>
    job(`bad-${m}`, "failed", m, { createdAt: minAgo(m), launchFailed: true, labelStepFailed: "edit", summary: "launch failed: label edit on o/a#1 failed: HTTP 502", ...over });
  /** A launch `m` minutes ago that got past its label step. */
  const ok = (m: number, status: Job["status"], over: Partial<Job> = {}) => job(`ok-${m}`, status, m, { createdAt: minAgo(m), ...over });
  const refused = (m: number) => ok(m, "failed", { launchFailed: true, summary: "launch failed: webhook HTTP 404" });
  const plan = (m: number, over: Partial<Job> = {}) => ok(m, "done", { mode: "plan", issue: undefined, ...over });
  const faults = (jobs: Job[], over: Partial<FaultInput> = {}) => pipelineFaults({ ...healthy, jobs, ...over });
  const count = (jobs: Job[], over: Partial<FaultInput> = {}) => faults(jobs, over).length;

  test("3 launches in a row in one repo that failed on labels; names the repo, the count, since when and the last error", () => {
    expect(faults([bad(60), bad(30)])).toEqual([]);
    expect(faults([bad(30, { summary: "launch failed: label edit on o/a#1 failed: HTTP 503" }), bad(90), bad(60, { labelStepFailed: "setup" })])).toEqual([{
      kind: "launch-failing",
      title: "Launches in o/a keep failing on GitHub labels",
      detail: "3 launches in a row failed since 2026-12-03 07:30 UTC, the last at 2026-12-03 08:30 UTC: label edit on o/a#1 failed: HTTP 503; no worker started, so none of them counts as an attempt and the pump keeps trying",
      action: "See `~/.agent-workflow/logs/pump.log` for the failing step",
      since: minAgo(90),
    }]);
  });

  test("webhook refusals, records from before the field, and failures spread over repos don't count", () => {
    expect(count([refused(90), refused(60), refused(30)])).toBe(0);
    expect(count([bad(90), bad(60), refused(30)])).toBe(0);
    const old = (m: number) => ok(m, "failed", { summary: "launch failed: label edit on o/a#1 failed: gh down" });
    expect(count([old(90), old(60), old(30)])).toBe(0);
    expect(count([bad(90), bad(60, { repo: "o/b" }), bad(30, { repo: "o/c" })])).toBe(0);
    const both = [90, 60, 30].flatMap((m) => [bad(m), bad(m + 5, { repo: "o/b" })]);
    expect(faults(both).map((f) => f.title)).toEqual(["Launches in o/b keep failing on GitHub labels", "Launches in o/a keep failing on GitHub labels"]);
  });

  test("a later launch there that got past its label step clears it, however its job ends; one elsewhere doesn't", () => {
    const three = [bad(90), bad(60), bad(30)];
    for (const j of [ok(10, "launched"), ok(10, "running"), ok(10, "done"), ok(10, "blocked"), ok(10, "failed"), ok(10, "stalled"), refused(10)]) expect(count([...three, j])).toBe(0);
    expect(count([...three, ok(10, "done", { repo: "o/b" })])).toBe(1);
    expect(count([ok(120, "done"), ...three])).toBe(1);
    expect(count([bad(90), ok(75, "done"), bad(60), bad(30)])).toBe(0); // only 2 since
  });

  test("a plan launch edits no issue label, so it clears failed setups but not failed edits", () => {
    const setup = { labelStepFailed: "setup" as const };
    expect(count([bad(90, setup), bad(60, setup), bad(30, setup), plan(10)])).toBe(0);
    expect(count([bad(90), bad(60), plan(45), bad(30), plan(10)])).toBe(1);
    expect(count([plan(90, { ...setup, status: "failed" }), plan(60, { ...setup, status: "failed" }), bad(30, setup)])).toBe(1);
  });

  test("a launch whose label edit is under way, or was cut off, neither clears it nor counts", () => {
    const pending = (m: number, status: Job["status"]) => ok(m, status, { labelsPending: true });
    for (const status of ["launched", "stalled"] as const) {
      expect(count([bad(90), bad(60), bad(30), pending(10, status)])).toBe(1);
      expect(count([bad(90), bad(60), pending(10, status)])).toBe(0);
    }
    expect(faults([bad(90), bad(60), pending(45, "stalled"), bad(30)])[0].detail).toStartWith("3 launches in a row");
  });

  test("only failures in the window count, and an excluded repo has none", () => {
    expect(count([bad(25 * 60), bad(60), bad(30)])).toBe(0);
    expect(count([bad(25 * 60), bad(60), bad(30)], { windowHours: 48 })).toBe(1);
    expect(count([bad(90), bad(60), bad(30)], { excluded: (r) => r === "o/a" })).toBe(0);
    expect(faultsFrom({ at: minAgo(5) }, {}, [bad(90), bad(60), bad(30)], NOW, undefined, (r) => r === "o/a")).toEqual([]);
  });

  test("an action per cause, and no URL or token in the text", () => {
    const f = (error: string) => faults([bad(90), bad(60), bad(30, { summary: `launch failed: ${error}` })])[0];
    expect(f("HTTP 403: You have exceeded a secondary rate limit").action).toStartWith("GitHub is rate-limiting");
    expect(f("HTTP 401: Bad credentials").action).toStartWith("Run `gh auth status`");
    expect(f("label edit on o/a#1 failed: 'agent:working' not found").action).toBe("Run `agentctl labels o/a`: the repo is missing a pipeline label");
    const text = JSON.stringify(f("HTTP 401 (https://api.github.com/graphql?x=1) token: ghp_abcdefghijklmnop1234"));
    expect(text).not.toContain("://");
    expect(text).not.toContain("ghp_");
    expect(text).toContain("<url>");
  });

  test("the digest lists it with the other faults", () => {
    expect(faultLines(faults([bad(90), bad(60), bad(30)]))[0]).toStartWith("- 🛠 **Pipeline: Launches in o/a keep failing on GitHub labels.** 3 launches in a row failed since");
  });
});

describe("decision-unrecorded", () => {
  const df = (count: number, sinceMin: number, lastMin = 0, error = "gh issue close 7 --repo o/a failed (1): HTTP 502"): DecisionFailure =>
    ({ since: minAgo(sinceMin), lastAt: minAgo(lastMin), count, error });

  test("only at 2 failed attempts, or once they've gone on for 30 min; one per decision, oldest first", () => {
    expect(kinds({ decisionFailures: { "o/a#7": df(1, 0) } })).toEqual([]);
    expect(kinds({ decisionFailures: { "o/a#7": df(1, 29) } })).toEqual([]);
    expect(kinds({ decisionFailures: { "o/a#7": df(2, 0) } })).toEqual(["decision-unrecorded"]);
    expect(kinds({ decisionFailures: { "o/a#7": df(1, 30) } })).toEqual(["decision-unrecorded"]);
    expect(kinds({ decisionFailures: { "o/a#7": { ...df(5, 90), since: "garbage" } } })).toEqual([]);
    expect(kinds({ decisionFailures: {} })).toEqual([]);
    const two = pipelineFaults({ ...healthy, decisionFailures: { "o/b#3": df(2, 10), "o/a#7": df(3, 70), "o/c#1": df(1, 5) } });
    expect(two.map((f) => f.title)).toEqual(["Your answer on decision o/a#7 isn't recorded", "Your answer on decision o/b#3 isn't recorded"]);
  });

  test("names the issue, how often and since when, and the manual decide command with the last error", () => {
    const [f] = pipelineFaults({ ...healthy, decisionFailures: { "o/a#7": df(2, 40, 10, "can't read https://github.com/o/a/issues/7\nsecond line") } });
    expect(f).toEqual({
      kind: "decision-unrecorded",
      title: "Your answer on decision o/a#7 isn't recorded",
      detail: `2 attempt(s) to record it failed since 2026-12-03 08:20 UTC, the last at 2026-12-03 08:50 UTC; the pump retries every ${DECISION_RETRY_MINUTES} min, and meanwhile the decision stays open and its repo gets no turn for it`,
      action: 'Record it by hand with `agentctl decide o/a#7 "<your answer>"` (last error: can\'t read <url> second line)',
      since: minAgo(40),
    });
  });
});

describe("trackDecisionFailure (syncAnswers' bookkeeping)", () => {
  test("keeps since from the first failure, counts up, moves lastAt, keeps the error like a tick failure's", () => {
    const s: Pick<State, "decisionFailures"> = {};
    trackDecisionFailure(s, "o/a#7", new Error("vision edit failed\nstack"), NOW - 40 * 60_000);
    trackDecisionFailure(s, "o/b#2", "a string", NOW - 20 * 60_000);
    trackDecisionFailure(s, "o/a#7", new Error(`close failed (https://x.test/y) ${"F".repeat(1000)}`), NOW);
    expect(s.decisionFailures!["o/b#2"]).toEqual({ since: minAgo(20), lastAt: minAgo(20), count: 1, error: "a string" });
    const a = s.decisionFailures!["o/a#7"];
    expect([a.since, a.lastAt, a.count]).toEqual([minAgo(40), minAgo(0), 2]);
    expect(a.error).toStartWith("close failed (<url> FFF");
    expect(a.error.length).toBe(TICK_ERROR_MAX);
  });
});

describe("codex-review-failing", () => {
  const cf = (count: number, over: Partial<CodexReviewFailure> = {}): CodexReviewFailure =>
    ({ since: minAgo(300), lastAt: minAgo(20), count, exit: 1, viaProxy: false, error: "something broke", ...over });
  const action = (over: Partial<CodexReviewFailure>) => pipelineFaults({ ...healthy, codexReviewFailure: cf(2, over) })[0].action;

  test("only at 2 failures in a row; none at 1, without a failure, or with a broken since", () => {
    expect(kinds({ codexReviewFailure: cf(1) })).toEqual([]);
    expect(kinds({ codexReviewFailure: undefined })).toEqual([]);
    expect(kinds({ codexReviewFailure: cf(2) })).toEqual(["codex-review-failing"]);
    expect(kinds({ codexReviewFailure: cf(7, { since: "garbage" }) })).toEqual([]);
  });

  test("names how often, since when, the exit and route, the cleaned error, and what's lost meanwhile", () => {
    const [f] = pipelineFaults({ ...healthy, codexReviewFailure: cf(3, { viaProxy: true, error: "error sending request for url (https://proxy.test/v1/responses)" }) });
    expect(f).toEqual({
      kind: "codex-review-failing",
      title: "Codex reviews keep failing",
      detail: "3 Codex review(s) in a row failed since 2026-12-03 04:00 UTC, the last at 2026-12-03 08:40 UTC (exit 1, via CLIProxyAPI): error sending request for url (<url>; meanwhile workers fall back to a reviewer subagent, so no cross-provider review happens",
      action: "Check CLIProxyAPI is running; `agentctl doctor` shows its line",
      since: minAgo(300),
    });
  });

  test("picks the action from the cause: proxy, connection, model, auth, timeout, missing CLI, generic", () => {
    const PROXY = "Check CLIProxyAPI is running; `agentctl doctor` shows its line";
    expect(action({ viaProxy: true, error: "stream disconnected before completion" })).toBe(PROXY);
    expect(action({ viaProxy: true, error: "unexpected status 500 Internal Server Error" })).toBe(PROXY);
    expect(action({ viaProxy: false, error: "error: Connection refused (os error 111)" })).toBe("Codex couldn't reach its API; check this machine's network, then `codex login status`");
    const MODEL = "`review.codexModel` may be retired; set a current model in the machine config";
    expect(action({ error: "unexpected status 404 Not Found: {\"detail\":\"...\"}" })).toBe(MODEL);
    expect(action({ viaProxy: true, error: "The model `gpt-6-astra` does not exist or you do not have access to it" })).toBe(MODEL);
    expect(action({ error: "model_not_found" })).toBe(MODEL);
    expect(action({ error: "unexpected status 401 Unauthorized: Your refresh token has expired; please log in again" })).toBe("Run `codex login`");
    expect(action({ viaProxy: true, error: "unexpected status 401 Unauthorized" })).toStartWith("CLIProxyAPI refused the request: check its key in");
    expect(action({ exit: 124, viaProxy: true, error: "" })).toBe("The review timed out after `review.timeoutMinutes`; raise it in the machine config, or check Codex");
    expect(action({ exit: 127, error: "timeout: failed to run command 'codex': No such file or directory" })).toBe("The `codex` CLI isn't on the workers' PATH; install it or fix PATH");
    expect(action({ error: "thread 'main' panicked at sandbox_migration" })).toBe("Run `codex review` by hand in a checkout to see the whole error (last error: thread 'main' panicked at sandbox_migration)");
    expect(action({ error: "" })).toContain("(last error: none recorded)");
  });
});

describe("trackCodexReview and codexReviewErrorText (review()'s bookkeeping)", () => {
  test("a failure keeps since from the first in a row and counts up; a success clears it and sets lastOkAt", () => {
    const s: Pick<State, "codexReview"> = {};
    trackCodexReview(s, { ok: false, exit: 1, viaProxy: true, error: "a" }, NOW - 60 * 60_000);
    trackCodexReview(s, { ok: false, exit: 124, viaProxy: false, error: "b" }, NOW);
    expect(s.codexReview).toEqual({ failure: { since: minAgo(60), lastAt: minAgo(0), count: 2, exit: 124, viaProxy: false, error: "b" } });
    trackCodexReview(s, { ok: true }, NOW + 60_000);
    expect(s.codexReview).toEqual({ lastOkAt: new Date(NOW + 60_000).toISOString() });
    trackCodexReview(s, { ok: false, exit: 1, viaProxy: false, error: "c" }, NOW + 120_000);
    expect(s.codexReview!.failure).toMatchObject({ count: 1, since: new Date(NOW + 120_000).toISOString() });
    expect(s.codexReview!.lastOkAt).toBe(new Date(NOW + 60_000).toISOString());
  });

  test("keeps the last error-looking line, without URLs, the key or bearer tokens, at most 300 chars", () => {
    const KEY = "cpk-0123456789abcdef";
    const out = `OpenAI Codex v0.200\nworkdir: /w\nERROR: request to https://proxy.test/v1 failed with key ${KEY}: Authorization: Bearer ${KEY}x\nShutting down`;
    const text = codexReviewErrorText(out, [KEY]);
    expect(text).toBe("ERROR: request to <url> failed with key <redacted>: Authorization: <redacted>");
    expect(text).not.toContain("0123456789");
    expect(codexReviewErrorText("just one line\n\n")).toBe("just one line");
    expect(codexReviewErrorText("")).toBe("");
    const long = codexReviewErrorText(`error: ${KEY.repeat(40)}${"x".repeat(500)}`, [KEY]);
    expect(long.length).toBe(TICK_ERROR_MAX);
    expect(long).not.toContain("cpk-");
    // Credentials it wasn't told about, in the shapes Codex or a proxy might echo them, go too; the error itself stays.
    const echoed = [
      `error: {"access_token": "abc.DEF-123", "refresh_token":"r1"}`,
      "error: api_key=plainvalue123 password: hunter2 Cookie: session=xyz",
      "error: proxy sent sk-proj-AbCdEf0123456789xyz and ghp_0123456789abcdefABCDEF",
      "error: token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl rejected",
      "error: unknown credential Zx9Qm2Lp8Rt4Vw6Yb1Nc3Df5Gh7Jk0As9 for this pool",
      "error: Authorization: Basic dXNlcjpwYXNz",
      "error: Cookie: theme=dark; sid=sess42abc\nnext line",
      "error: Set-Cookie: sid=sess42abc; Path=/; HttpOnly",
    ].map((l) => codexReviewErrorText(l));
    expect(echoed).toEqual([
      `error: {"access_token": "<redacted>", "refresh_token":"<redacted>"}`,
      "error: api_key=<redacted> password: <redacted> Cookie: <redacted>",
      "error: proxy sent <redacted> and <redacted>",
      "error: token <redacted> rejected",
      "error: unknown credential <redacted> for this pool",
      "error: Authorization: <redacted>",
      "error: Cookie: <redacted>",
      "error: Set-Cookie: <redacted>",
    ]);
    for (const plain of ["ERROR: unexpected status 401 Unauthorized: Your refresh token has expired; please log in again",
      "error: The model `gpt-6-astra` does not exist", "error: Connection refused (os error 111)"])
      expect(codexReviewErrorText(plain)).toBe(plain);
    // A key cut by the 300-char limit can't leave a prefix behind: it is replaced before cutting.
    expect(codexReviewErrorText(`error: ${"y".repeat(290)}${KEY}`, [KEY])).not.toContain("cpk");
  });
});

describe("faultsFrom (what the digest and overview feed it)", () => {
  test("reads status.json's at and its quota reason, and state's quotaUnknownSince", () => {
    const status = { at: minAgo(5), quota: { state: "unknown", detail: "Claude quota reading is stale" } };
    const [f] = faultsFrom(status, { quotaUnknownSince: minAgo(90) }, [], NOW);
    expect(f.kind).toBe("quota-unknown");
    expect(f.detail).toContain("(Claude quota reading is stale)");
    expect(faultsFrom(status, {}, [], NOW)).toEqual([]);
    expect(faultsFrom({}, {}, [], NOW).map((x) => x.kind)).toEqual(["pump-not-ticking"]);
    // A good reading in status.json doesn't lend its detail to a stale quotaUnknownSince.
    expect(faultsFrom({ at: minAgo(5), quota: { state: "normal", detail: "Claude week 30%" } }, { quotaUnknownSince: minAgo(90) }, [], NOW)[0].detail).not.toContain("week 30%");
  });
  test("reads state's tickFailure", () => {
    const tickFailure: TickFailure = { since: minAgo(40), lastAt: minAgo(1), count: 4, error: "boom" };
    expect(faultsFrom({ at: minAgo(40) }, { tickFailure }, [], NOW).map((x) => x.kind)).toEqual(["tick-failing"]);
  });
  test("reads state's decisionFailures", () => {
    const decisionFailures = { "o/a#7": { since: minAgo(40), lastAt: minAgo(10), count: 2, error: "boom" } };
    expect(faultsFrom({ at: minAgo(5) }, { decisionFailures }, [], NOW).map((x) => x.kind)).toEqual(["decision-unrecorded"]);
  });
  test("reads state's codexReview failure", () => {
    const codexReview = { lastOkAt: minAgo(600), failure: { since: minAgo(40), lastAt: minAgo(10), count: 2, exit: 1, viaProxy: false, error: "boom" } };
    expect(faultsFrom({ at: minAgo(5) }, { codexReview }, [], NOW).map((x) => x.kind)).toEqual(["codex-review-failing"]);
    expect(faultsFrom({ at: minAgo(5) }, { codexReview: { lastOkAt: minAgo(1) } }, [], NOW)).toEqual([]);
  });
  test("reads state's repoCache: a repo whose gh repo view has failed for an hour", () => {
    const repo = { slug: "o/a", localPath: "/g/a", defaultBranch: "master", hasWorkflows: false, pushedAt: "", eligible: true, lookupFailedSince: minAgo(61), lookupError: "HTTP 502" };
    const [f] = faultsFrom({ at: minAgo(5) }, { repoCache: { at: minAgo(5), repos: [repo] } }, [], NOW);
    expect(f).toMatchObject({ kind: "repo-lookup-failing", severity: "warn" });
    // The digest marks it as a warning, like the other warn faults.
    expect(faultLines([f])[0]).toStartWith("- ⚠️ **Pipeline: GitHub lookups of o/a keep failing.** o/a since");
    expect(faultsFrom({ at: minAgo(5) }, { repoCache: { at: minAgo(5), repos: [{ ...repo, lookupFailedSince: minAgo(59) }] } }, [], NOW)).toEqual([]);
    // A repo the config excludes now isn't named, even before the cached list catches up.
    expect(faultsFrom({ at: minAgo(5) }, { repoCache: { at: minAgo(5), repos: [repo] } }, [], NOW, undefined, (r) => r === "o/a")).toEqual([]);
  });
  test("reads state's stuckWorktrees", () => {
    const stuck: StuckWorktree[] = [{ path: "/x/j1", jobId: "j1", error: "EACCES", since: minAgo(90) }];
    expect(faultsFrom({ at: minAgo(5) }, { stuckWorktrees: stuck }, [], NOW).map((x) => x.kind)).toEqual(["leftover-worktrees"]);
  });
});

describe("trackQuotaUnknown (the pump's bookkeeping)", () => {
  test("sets it when the reading turns unknown, keeps it while unknown, clears it on a good reading", () => {
    const s: Pick<State, "quotaUnknownSince"> = {};
    trackQuotaUnknown(s, "normal", NOW - 3 * 3_600_000);
    expect(s.quotaUnknownSince).toBeUndefined();
    trackQuotaUnknown(s, "unknown", NOW - 2 * 3_600_000);
    expect(s.quotaUnknownSince).toBe(minAgo(120));
    trackQuotaUnknown(s, "unknown", NOW - 3_600_000);
    trackQuotaUnknown(s, "unknown", NOW);
    expect(s.quotaUnknownSince).toBe(minAgo(120));
    trackQuotaUnknown(s, "tight", NOW);
    expect("quotaUnknownSince" in s).toBe(false);
    trackQuotaUnknown(s, "exhausted", NOW);
    expect("quotaUnknownSince" in s).toBe(false);
  });

  // That the pump's pass records it before it can return early is tested on the pass itself, in tests/tick.test.ts.
});

describe("trackTickFailure (the pump's bookkeeping)", () => {
  test("keeps since across failures in a row, counts them, and keeps the last error's first line", () => {
    const s: Pick<State, "tickFailure"> = {};
    trackTickFailure(s, new Error("gh search issues failed (1): HTTP 403: rate limit\nmore detail\nmore"), NOW - 20 * 60_000);
    expect(s.tickFailure).toEqual({ since: minAgo(20), lastAt: minAgo(20), count: 1, error: "gh search issues failed (1): HTTP 403: rate limit" });
    trackTickFailure(s, new Error("gh: HTTP 401: Bad credentials"), NOW - 10 * 60_000);
    trackTickFailure(s, "a thrown string", NOW);
    expect(s.tickFailure).toEqual({ since: minAgo(20), lastAt: minAgo(0), count: 3, error: "a thrown string" });
  });
  test("strips URLs and caps the error at TICK_ERROR_MAX chars", () => {
    const s: Pick<State, "tickFailure"> = {};
    trackTickFailure(s, new Error(`HTTP 403 (https://api.github.com/search/issues?q=x) request ID ${"F".repeat(1000)}`), NOW);
    expect(s.tickFailure!.error).toStartWith("HTTP 403 (<url> request ID FFF");
    expect(s.tickFailure!.error).toHaveLength(TICK_ERROR_MAX);
    expect(s.tickFailure!.error).not.toContain("://");
  });
});

describe("upkeep-failing", () => {
  const uf = (sinceMin: number, over: Partial<UpkeepFailure> = {}): UpkeepFailure => ({ since: minAgo(sinceMin), lastAt: minAgo(5), count: 18, error: "umbrella read returned no data: gh: API rate limit exceeded", ...over });

  test("only once a check has kept failing for 3 hours, and at least 3 times", () => {
    expect(kinds({ upkeepFailures: { umbrella: { "o/a": uf(179) } } })).toEqual([]);
    expect(kinds({ upkeepFailures: { umbrella: { "o/a": uf(180) } } })).toEqual(["upkeep-failing"]);
    // One or two failures before the machine was off for the night aren't a check that keeps failing.
    expect(kinds({ upkeepFailures: { umbrella: { "o/a": uf(600, { count: 2 }) } } })).toEqual([]);
    expect(kinds({ upkeepFailures: { umbrella: { "o/a": uf(600, { count: 3 }) } } })).toEqual(["upkeep-failing"]);
    expect(kinds({ upkeepFailures: { roadmap: { "o/a": uf(600, { since: "garbage" }) } } })).toEqual([]);
    expect(kinds({ upkeepFailures: {} })).toEqual([]);
  });

  test("one warning per check, naming its repos, what is affected and what to do by the error", () => {
    const fs = pipelineFaults({ ...healthy, upkeepFailures: {
      umbrella: { "o/b": uf(200), "o/a": uf(300, { error: "gh issue close 8 failed (1): HTTP 502" }), "o/new": uf(10) },
      roadmap: { "o/a": uf(240, { error: "" }) },
    } });
    expect(fs).toHaveLength(2);
    expect(fs[0]).toMatchObject({ kind: "upkeep-failing", severity: "warn", since: minAgo(300), title: "The umbrella PR check for 2 repos keeps failing", action: "See `~/.agent-workflow/logs/pump.log` for the failing step" });
    expect(fs[0].detail).toStartWith("o/a since 2026-12-03 04:00 UTC (18 times, the last at 2026-12-03 08:55 UTC): gh issue close 8 failed (1): HTTP 502; o/b since 2026-12-03 05:40 UTC");
    expect(fs[0].detail).toContain("count toward the stack cap");
    expect(fs[0].detail).not.toContain("o/new");
    expect(fs[1]).toMatchObject({ title: "The Roadmap check for o/a keeps failing", since: minAgo(240) });
    expect(fs[1].detail).toContain("no error recorded");
    const [rate] = pipelineFaults({ ...healthy, upkeepFailures: { umbrella: { "o/b": uf(200) } } });
    expect(rate.action).toStartWith("GitHub is rate-limiting");
  });

  test("faultsFrom reads state's upkeepFailures, leaves out excluded repos, and the digest marks it as a warning", () => {
    const state = { upkeepFailures: { roadmap: { "o/a": uf(200) } } };
    const fs = faultsFrom({ at: minAgo(5) }, state, [], NOW);
    expect(faultLines(fs)[0]).toStartWith("- ⚠️ **Pipeline: The Roadmap check for o/a keeps failing.** o/a since");
    expect(faultsFrom({ at: minAgo(5) }, state, [], NOW, undefined, (r) => r === "o/a")).toEqual([]);
  });
});

describe("trackUpkeep (the pump's bookkeeping)", () => {
  const M = 60_000;
  const track = (s: Pick<State, "upkeepFailures">, check: "umbrella" | "roadmap", outcomes: Record<string, string | null>, ago: number, repos = ["o/a", "o/b"]) =>
    trackUpkeep(s, check, repos, new Map(Object.entries(outcomes)), NOW - ago * M);

  test("keeps since per check and repo, counts up, clears a repo whose check works, and leaves one without an outcome", () => {
    const s: Pick<State, "upkeepFailures"> = {};
    track(s, "umbrella", { "o/a": "boom", "o/b": "boom" }, 30);
    track(s, "roadmap", { "o/a": null, "o/b": "bad" }, 30);
    track(s, "umbrella", { "o/a": "later" }, 20);
    expect(s.upkeepFailures).toEqual({
      umbrella: { "o/a": { since: minAgo(30), lastAt: minAgo(20), count: 2, error: "later" }, "o/b": { since: minAgo(30), lastAt: minAgo(30), count: 1, error: "boom" } },
      roadmap: { "o/b": { since: minAgo(30), lastAt: minAgo(30), count: 1, error: "bad" } },
    });
    track(s, "umbrella", { "o/a": null, "o/b": null }, 10);
    expect(Object.keys(s.upkeepFailures!)).toEqual(["roadmap"]);
    track(s, "roadmap", { "o/b": null }, 0);
    expect("upkeepFailures" in s).toBe(false);
  });

  test("drops a repo that's no longer eligible, and starts over when it's back", () => {
    const s: Pick<State, "upkeepFailures"> = {};
    track(s, "umbrella", { "o/a": "boom", "o/b": "boom" }, 30);
    track(s, "umbrella", { "o/a": "boom" }, 20, ["o/a"]);
    expect(Object.keys(s.upkeepFailures!.umbrella!)).toEqual(["o/a"]);
    track(s, "umbrella", { "o/a": "boom", "o/b": "boom" }, 10);
    expect(s.upkeepFailures!.umbrella!["o/b"]).toMatchObject({ since: minAgo(10), count: 1 });
  });

  test("keeps the error's first line without URLs or credentials", () => {
    const s: Pick<State, "upkeepFailures"> = {};
    track(s, "umbrella", { "o/a": "HTTP 401 (https://api.github.com/graphql) token=MARKERsecret ghp_abcdefghijkl1234\nmore" }, 0);
    const { error } = s.upkeepFailures!.umbrella!["o/a"];
    expect(error).toStartWith("HTTP 401 (<url>");
    expect(error).not.toMatch(/:\/\/|MARKER|ghp_|more/);
  });
});

describe("trackStuckWorktrees (the pump's bookkeeping)", () => {
  test("keeps since while a path stays stuck, adds new ones, drops the ones the sweep removed, clears when none are left", () => {
    const s: Pick<State, "stuckWorktrees"> = {};
    const f = (path: string, error = "EACCES") => ({ path, jobId: path, error });
    trackStuckWorktrees(s, [], NOW - 3 * 3_600_000);
    expect("stuckWorktrees" in s).toBe(false);
    trackStuckWorktrees(s, [f("a")], NOW - 2 * 3_600_000);
    trackStuckWorktrees(s, [f("a", "EPERM"), f("b")], NOW - 3_600_000);
    expect(s.stuckWorktrees).toEqual([
      { path: "a", jobId: "a", error: "EPERM", since: minAgo(120) },
      { path: "b", jobId: "b", error: "EACCES", since: minAgo(60) },
    ]);
    trackStuckWorktrees(s, [f("b")], NOW);
    expect(s.stuckWorktrees).toEqual([{ path: "b", jobId: "b", error: "EACCES", since: minAgo(60) }]);
    trackStuckWorktrees(s, [], NOW);
    expect("stuckWorktrees" in s).toBe(false);
  });
});

describe("digest fault lines", () => {
  test("one line per fault: title, detail, action", () => {
    const fs = pipelineFaults({ now: NOW, statusAt: minAgo(45), jobs: [] });
    expect(faultLines(fs)).toEqual([
      "- 🛠 **Pipeline: The pump isn't ticking.** Its last run finished 45 min ago (2026-12-03 08:15 UTC); it should run every 10 min, so no jobs are launched or reaped. Check `systemctl --user status agent-pump.timer` and `~/.agent-workflow/logs/pump.log`.",
    ]);
    expect(faultLines([])).toEqual([]);
  });
});

describe("firstErrorLine (what pr-wait keeps of a failed gh call)", () => {
  test("keeps the first non-empty line, with URLs and credentials taken out", () => {
    const out = "\n  HTTP 401: Bad credentials (https://api.github.com/graphql) token=ghp_abcdefghijklmnopqrstuvwxyz\nTry authenticating with:  gh auth login\n";
    const text = firstErrorLine(out);
    expect(text).toBe("HTTP 401: Bad credentials (<url> token=<redacted>");
  });

  test("is cut to TICK_ERROR_MAX and empty for empty output", () => {
    expect(firstErrorLine("x".repeat(1000)).length).toBe(TICK_ERROR_MAX);
    expect(firstErrorLine(" \n ")).toBe("");
  });
});

describe("t3-schedule (#147)", () => {
  const faults = (t3Schedules: unknown, digest?: unknown) => faultsFrom({ at: minAgo(5) }, { t3Schedules, digest } as any, [], NOW);

  test("one warning names each schedule, its problems and the message that fixes it", () => {
    const [f, ...rest] = faults({ "Agent digest": { "outdated prompt": minAgo(50) }, "Agent job": { disabled: minAgo(90), "wrong type": minAgo(20) } });
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ kind: "t3-schedule", severity: "warn", since: minAgo(90), title: "T3's schedules don't match the repo: Agent job (disabled, wrong type); Agent digest (outdated prompt)" });
    expect(f!.detail).toContain("`t3/digest-prompt.md`");
    expect(f!.detail).toContain("isn't `webhook`");
    expect(f!.action).toContain("`t3/update-schedules.md`");
    expect(f!.action).toContain('`"t3ScheduleCheck": false`');
  });
  test("the off switch is offered only for a prompt", () => {
    expect(faults({ "Agent job": { missing: minAgo(5) } })[0]!.action).not.toContain("t3ScheduleCheck");
  });
  test("no record, or one in no form we know: no fault", () => {
    for (const r of [undefined, null, {}, "x", { "Agent job": {} }, { "Agent job": { missing: "soon" } }, { Other: { missing: minAgo(5) } }, { "Agent job": { odd: minAgo(5) } }]) expect(faults(r)).toEqual([]);
  });
  test("next to digest-overdue, a missing or switched-off digest schedule is named as the cause, not run", () => {
    const overdue = { lastAt: minAgo(48 * 60) };
    for (const [problem, text] of [["missing", "is missing"], ["disabled", "is switched off"]] as const) {
      const both = faults({ "Agent digest": { [problem]: minAgo(5) } }, overdue);
      expect(both.map((f) => f.kind)).toEqual(["t3-schedule", "digest-overdue"]);
      expect(both[1]!.detail).toContain(text);
      expect(both[1]!.detail).not.toContain("machine is off");
      expect(both[1]!.action).toContain("`t3/update-schedules.md`");
      expect(both[1]!.action).not.toContain("schedule in T3 now");
    }
    // An old prompt, or the other schedule, says nothing about why no digest ran.
    for (const r of [{ "Agent digest": { "outdated prompt": minAgo(5) } }, { "Agent job": { missing: minAgo(5) } }])
      expect(faults(r, overdue)[1]!.action).toContain("schedule in T3 now");
  });
});

describe("digest-overdue (#145)", () => {
  const H = 60;
  const faults = (digest: unknown) => faultsFrom({ at: minAgo(5) }, { digest } as any, [], NOW);

  test("a warning once the last digest is more than 26h old, with both ways out", () => {
    expect(faults({ lastAt: minAgo(26 * H) })).toEqual([]);
    const [f, ...rest] = faults({ lastAt: minAgo(48 * H) });
    expect(rest).toEqual([]);
    expect(faults({ lastAt: minAgo(26 * H + 1) })).toMatchObject([{ kind: "digest-overdue", severity: "warn" }]);
    expect(f).toMatchObject({ kind: "digest-overdue", severity: "warn", since: minAgo(48 * H), title: "The daily digest hasn't run for 48h" });
    expect(f!.action).toContain("`Agent digest` schedule in T3");
    expect(f!.action).toContain("`agentctl digest`");
    expect(f!.action).toContain("`t3/control-thread-bootstrap.md`");
  });
  test("with no digest on record, counted from when the pump first found none", () => {
    expect(faults({ trackedSince: minAgo(26 * H) })).toEqual([]);
    expect(faults({ trackedSince: minAgo(27 * H) })).toMatchObject([{ kind: "digest-overdue", severity: "warn", title: "No daily digest has run on this machine yet" }]);
    // A digest on record counts, whatever an older baseline says.
    expect(faults({ trackedSince: minAgo(90 * H), lastAt: minAgo(2 * H) })).toEqual([]);
  });
  test("nothing on record, or only malformed or future times: no fault", () => {
    for (const d of [undefined, null, {}, "x", { lastAt: "soon" }, { lastAt: 5 }, { lastAt: minAgo(-60), trackedSince: "x" }]) expect(faults(d)).toEqual([]);
  });
  test("trackDigest notes a start time once, only while no digest is on record", () => {
    const at = new Date(NOW).toISOString();
    const after = (digest?: unknown) => {
      const s = { digest } as Pick<State, "digest">;
      trackDigest(s, NOW);
      return s.digest;
    };
    expect(after()).toEqual({ trackedSince: at });
    expect(after({ trackedSince: minAgo(90) })).toEqual({ trackedSince: minAgo(90) });
    expect(after({ lastAt: minAgo(90) })).toEqual({ lastAt: minAgo(90) });
    for (const d of [null, "x", { trackedSince: "x" }, { trackedSince: minAgo(-60) }]) expect(after(d)).toEqual({ trackedSince: at });
    expect(after({ lastAt: minAgo(-60) })).toEqual({ lastAt: minAgo(-60), trackedSince: at });
  });
});
