import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";
import { faultsFrom } from "../src/faults";
import { kickedAt } from "../src/pump";

// The pass writes status.json, state.json and job records, so it runs in its own process on a scratch state folder,
// with everything it calls outside the pump faked (tests/fixtures/tick-pass.ts).
type Out = {
  ret: boolean | null;
  threw: string | null;
  status: Record<string, any> | null;
  state: Record<string, any> | null;
  stateUnchanged: boolean;
  printed: Record<string, any> | null;
  calls: string[];
  launches: { mode: string; repo: string; issue?: number; reason: string }[][];
  syncs: { repo: string; checkOnly: boolean }[];
  issueViews: string[];
  searches: { scopes: string[]; labels: string[] }[];
  answersFrom: (Issue[] | null)[];
  answerViews?: string[];
  log: string[];
  roadmapEdits?: string[];
  labelEdits: string[];
  comments: string[];
};
type Issue = { repo: string; number: number; labels: string[] };
let out: Record<string, Out>;
type ReapOut = Out & { reaped: string[]; jobs: Record<string, string> };
let machineOff: ReapOut[];
let gaps: Record<string, ReapOut>;
let earlyEnds: Record<string, { passes: ReapOut[]; last: ReapOut }>;
let days: { oldDay: string; recentDay: string };
let oldUnknown: string;
let digest: Record<"first" | "later" | "recorded" | "dryRun" | "midPass" | "midPassOld", Out> & { now: number; ranAt: string };
let login: Record<string, Out & { jobs: Record<string, string>; launchLabels: string[] }>;
let loginNow: number;
let schedules: Record<"outdated" | "again" | "dryRun" | "off" | "backOn" | "unknown" | "throwing" | "fixed", Out>;
type NotStarting = Out & { jobs: Record<string, string>; launched: string[] };
let notStarting: Record<"steps" | "healed", NotStarting[]> & { modes: Record<string, { early: NotStarting; due: NotStarting }>; once: NotStarting; dryRun: NotStarting; now: number };
let upkeep: Record<"first" | "second" | "third" | "dryRun" | "oneRepo" | "gone" | "failsAgain" | "works", Out> & { writes: string[]; now: number };
beforeAll(() => {
  const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "tick-pass.ts")], {
    env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "tick-test-")) }, stdout: "pipe", stderr: "pipe",
  });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  ({ days, oldUnknown, digest, notStarting, login, loginNow, schedules, upkeep, machineOff, gaps, earlyEnds, ...out } = JSON.parse(p.stdout.toString()));
});

const LAUNCHING = ["issueView", "syncLocalCheckout", "launchAll"];
const ALL_LABELS = ["agent:decision", "agent:ready", "agent:improvement", "agent:stacked", "agent:paused"];
const LAUNCH_LABELS = ALL_LABELS.slice(1);
const ref = (i: Issue) => `${i.repo}#${i.number}`;
const called = (o: Out, ...names: string[]) => names.filter((n) => o.calls.includes(n));
/** The given calls in the order the pass made them (called() keeps the order they're named in). */
const order = (o: Out, ...names: string[]) => o.calls.filter((c) => names.includes(c));

describe("tickOnce: umbrella and Roadmap upkeep that keeps failing (#137)", () => {
  const iso = (min: number) => new Date(upkeep.now + min * 60_000).toISOString();
  const entry = (since: number, last: number, count: number, error: string) => ({ since: iso(since), lastAt: iso(last), count, error });
  const faults = (o: Out, min: number) => faultsFrom(o.status!, o.state as any, [], upkeep.now + min * 60_000).filter((f) => f.kind === "upkeep-failing");
  const UMBRELLA = "umbrella read returned no data: gh: You have exceeded a secondary rate limit (<url>";
  const ROADMAP = "roadmap vision read returned no data: gh: You have exceeded a secondary rate limit (<url>";

  test("a refused read is logged, counts against every repo, edits nothing, and the pass goes on to launch", () => {
    const o = upkeep.first;
    expect(o.threw).toBeNull();
    expect(o.log).toContain(`umbrella check failed: ${UMBRELLA}`);
    expect(o.log).toContain(`roadmap check failed: ${ROADMAP}`);
    expect(called(o, "launchAll")).toEqual(["launchAll"]);
    expect(o.state!.upkeepFailures).toEqual({
      umbrella: { "o/a": entry(0, 0, 1, UMBRELLA), "o/b": entry(0, 0, 1, UMBRELLA) },
      roadmap: { "o/a": entry(0, 0, 1, ROADMAP), "o/b": entry(0, 0, 1, ROADMAP) },
    });
    expect(upkeep.writes).toEqual([]);
  });

  test("since survives the passes, and the faults come once it has gone on for 3 hours, one per check", () => {
    expect(upkeep.second.state!.upkeepFailures.umbrella["o/a"]).toEqual(entry(0, 90, 2, UMBRELLA));
    expect(faults(upkeep.second, 90)).toEqual([]);
    expect(upkeep.third.state!.upkeepFailures.umbrella["o/a"]).toEqual(entry(0, 180, 3, UMBRELLA));
    expect(faults(upkeep.third, 179)).toEqual([]);
    expect(faults(upkeep.third, 180).map((f) => f.title)).toEqual(["The umbrella PR check for 2 repos keeps failing", "The Roadmap check for 2 repos keeps failing"]);
  });

  test("a dry run records nothing", () => {
    expect(upkeep.dryRun.stateUnchanged).toBe(true);
  });

  test("a working check clears its repo's entry; one repo's failed block keeps only that repo's", () => {
    const o = upkeep.oneRepo;
    expect(o.state!.upkeepFailures).toEqual({ umbrella: { "o/b": entry(0, 190, 4, "left as is, its stack couldn't be read: Something went wrong") } });
    expect(o.status!.umbrellas).toEqual(["o/b: umbrella check failed: left as is, its stack couldn't be read: Something went wrong"]);
    expect(faults(o, 190).map((f) => f.title)).toEqual(["The umbrella PR check for o/b keeps failing"]);
  });

  test("a repo that's no longer eligible loses its entry, and one working pass clears the rest", () => {
    expect(upkeep.gone.state).not.toHaveProperty("upkeepFailures");
    expect(upkeep.failsAgain.state!.upkeepFailures.umbrella["o/b"]).toEqual(entry(210, 210, 1, UMBRELLA));
    expect(upkeep.works.state).not.toHaveProperty("upkeepFailures");
    expect(faults(upkeep.works, 220)).toEqual([]);
  });
});

describe("tickOnce: the digest's record (#145)", () => {
  const overdue = (o: Out, hours: number) => faultsFrom({ at: new Date(digest.now + hours * 3_600_000).toISOString() }, o.state as any, [], digest.now + hours * 3_600_000).filter((f) => f.kind === "digest-overdue");

  test("with no digest on record, the first pass notes the time, later ones keep it, and the fault comes after 26h", () => {
    expect(digest.first.state!.digest).toEqual({ trackedSince: new Date(digest.now).toISOString() });
    expect(digest.later.state!.digest).toEqual(digest.first.state!.digest);
    expect(overdue(digest.later, 26)).toEqual([]);
    expect(overdue(digest.later, 27)).toHaveLength(1);
  });
  test("a digest on record gets no start time, and a dry run notes nothing", () => {
    expect(digest.recorded.state!.digest).toEqual({ lastAt: digest.ranAt });
    expect(digest.dryRun.stateUnchanged).toBe(true);
  });
  test("a digest that runs during the pass keeps its record, and the pass its own changes", () => {
    for (const o of [digest.midPass, digest.midPassOld]) {
      expect(o.threw).toBeNull();
      expect(o.state!.digest).toEqual({ lastAt: digest.ranAt });
      expect(o.state!.lastPassAt).toBe(o.status!.at);
    }
  });
});

describe("tickOnce: early returns, in order", () => {
  test("a self-update that just updated the checkout ends the tick before anything else, even while paused", () => {
    const o = out.updated;
    expect(o.ret).toBe(true);
    expect(o.status).toMatchObject({ decision: "updated aaaaaaa → bbbbbbb", selfUpdate: { from: "a".repeat(40), to: "b".repeat(40) } });
    expect(o.calls).toEqual(["loadConfig", "realSelfUpdateIO", "selfUpdateTick"]);
  });

  test("a self-update hold still syncs answers, sweeps and reaps, but launches nothing, even with a slot and work free", () => {
    const o = out.hold;
    expect(o.ret).toBe(false);
    expect(o.status!.decision).toBe("holding launches to update to bbbbbbb");
    // A pass that can launch reads the quota once, after reaping and the umbrella and roadmap checks.
    expect(order(o, "syncAnswers", "sweepWorktrees", "reap", "reconcileUmbrellas", "reconcileRoadmaps", "fetchQuota"))
      .toEqual(["syncAnswers", "sweepWorktrees", "reap", "reconcileUmbrellas", "reconcileRoadmaps", "fetchQuota"]);
    expect(called(o, ...LAUNCHING)).toEqual([]);
  });

  test("paused: after the answer sync, sweep and quota reading, before the webhook check, reaping and launching", () => {
    const o = out.paused;
    expect(o.ret).toBe(false);
    expect(o.status!.decision).toBe("paused (agentctl resume to restart)");
    expect(order(o, "syncAnswers", "sweepWorktrees", "fetchQuota")).toEqual(["syncAnswers", "sweepWorktrees", "fetchQuota"]);
    expect(called(o, "readWebhook", "reap", "memAvailableMb", ...LAUNCHING)).toEqual([]);
  });

  test("paused: the pass's one search feeds the answer sync, and nothing more is searched", () => {
    const o = out.paused;
    expect(o.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }]);
    expect(o.calls.indexOf("searchOpenIssuesByLabels")).toBeLessThan(o.calls.indexOf("syncAnswers"));
    expect(o.answersFrom).toEqual([[]]);
  });

  test("paused: a worktree the sweep couldn't remove is still recorded", () => {
    expect(out.paused.state!.stuckWorktrees).toEqual([{ path: "/w/stuck", jobId: "20261201-0000-implement-a-1-stuk", error: "EACCES", since: out.paused.status!.at }]);
  });

  test("no webhook URL: not configured, before reaping and the slot checks", () => {
    const o = out.noWebhook;
    expect(o.ret).toBe(false);
    expect(o.status!.decision).toStartWith("not configured: no webhook URL");
    expect(called(o, "reap", "memAvailableMb", ...LAUNCHING)).toEqual([]);
    expect(order(o, "readWebhook", "fetchQuota")).toEqual(["readWebhook", "fetchQuota"]);
  });

  test("no free slots: all busy, quota exhausted, or maxWorkers 0, each before the memory check", () => {
    expect(out.slotsBusy.status!.decision).toBe("all worker slots busy");
    expect(out.quotaExhausted.status!.decision).toBe("quota exhausted, waiting: weekly budget used up");
    expect(out.maxWorkersZero.status!.decision).toBe("maxWorkers is 0, so nothing launches");
    for (const o of [out.slotsBusy, out.quotaExhausted, out.maxWorkersZero]) {
      expect(o.ret).toBe(false);
      expect(called(o, "reap", "fetchQuota", "memAvailableMb")).toEqual(["reap", "fetchQuota", "memAvailableMb"]);
      expect(called(o, ...LAUNCHING)).toEqual([]);
    }
    expect(out.slotsBusy.status).toMatchObject({ limit: 1, slots: 0, memMb: 1000 });
  });

  test("low memory: before selection, even with an improvement waiting", () => {
    const o = out.lowMemory;
    expect(o.ret).toBe(false);
    expect(o.status).toMatchObject({ decision: "low memory: 1000 MB free (< 1500)", slots: 1 });
    expect(called(o, ...LAUNCHING)).toEqual([]);
  });
});

describe("tickOnce: quota-unknown bookkeeping", () => {
  test("runs right after reading the quota, so an unknown reading is recorded even when every slot is busy", () => {
    const o = out.quotaUnknown;
    expect(o.status!.decision).toBe("all worker slots busy");
    expect(o.state!.quotaUnknownSince).toBe(o.status!.at);
  });
  test("a known reading leaves nothing behind", () => {
    expect("quotaUnknownSince" in out.slotsBusy.state!).toBe(false);
  });
  test("paused: a feed that came back clears an old quota-unknown record, so the fault doesn't outlive the outage", () => {
    const o = out.pausedQuotaKnown;
    expect(o.status!.decision).toBe("paused (agentctl resume to restart)");
    expect("quotaUnknownSince" in o.state!).toBe(false);
    expect(o.status!.quota).toMatchObject({ state: "normal" });
  });
  test("paused: a feed still unknown keeps the original start, or records one", () => {
    expect(out.pausedQuotaUnknown.state!.quotaUnknownSince).toBe(oldUnknown);
    expect(out.pausedQuotaUnknown.status!.quota).toMatchObject({ state: "unknown", detail: "dashboard unreachable" });
    expect(out.pausedQuotaUnknownNew.state!.quotaUnknownSince).toBe(out.pausedQuotaUnknownNew.status!.at);
  });
  test("paused: a quota read that throws is logged, leaves the record as it is, and the pass still ends paused", () => {
    const o = out.pausedQuotaThrows;
    expect(o).toMatchObject({ ret: false, threw: null });
    expect(o.status!.decision).toBe("paused (agentctl resume to restart)");
    expect(o.state!.quotaUnknownSince).toBe(oldUnknown);
    expect(o.log).toEqual(["quota read failed: review.proxyUrl.trim is not a function", "tick: paused (agentctl resume to restart)"]);
  });
  test("paused: the quota reading still launches and reaps nothing", () => {
    for (const o of [out.pausedQuotaKnown, out.pausedQuotaUnknown, out.pausedQuotaUnknownNew]) {
      expect(o.ret).toBe(false);
      expect(o.status!.decision).toBe("paused (agentctl resume to restart)");
      expect(called(o, "readWebhook", "reap", ...LAUNCHING)).toEqual([]);
    }
  });
});

describe("tickOnce: re-selection", () => {
  test("a plan whose repo's last filed issue is still open and not stacked is dropped, and the turn goes to the next repo", () => {
    const o = out.planBlocked;
    expect(o.issueViews).toEqual(["o/a#5"]);
    expect(o.launches).toEqual([[{ mode: "plan", repo: "o/b", reason: "pipeline empty: improvement turn" }]]);
    expect(o.syncs.map((s) => s.repo)).toEqual(["o/b"]);
    expect(o.status!.decision).toBe("launched 1 job(s)");
  });
  test("every plan in a selection is checked, not just the first: a later one still waiting on its last issue is dropped", () => {
    const o = out.planBlockedSecond;
    // o/a#5 is closed and o/c#7 stacked, so both plan; o/b#6 is open and unstacked. o/a#5 isn't viewed again on re-selection.
    expect(o.issueViews).toEqual(["o/a#5", "o/b#6", "o/c#7"]);
    expect(o.launches.map((ls) => ls.map((l) => `${l.mode} ${l.repo}`))).toEqual([["plan o/a", "plan o/c"]]);
    expect(o.syncs.map((s) => s.repo)).toEqual(["o/a", "o/c"]);
    expect(o.status!.decision).toBe("launched 2 job(s)");
  });
  test("a failed read of a plan's last issue isn't kept for the pass: a re-selection asks again", () => {
    const o = out.planViewRetry;
    expect(o.issueViews).toEqual(["o/a#5", "o/b#6", "o/a#5"]);
    expect(o.launches.map((ls) => ls.map((l) => `${l.mode} ${l.repo}`))).toEqual([["plan o/a", "plan o/c"]]);
  });
  test("a repo whose local checkout can't be synced is skipped, and its sync result is recorded", () => {
    const o = out.syncBlocking;
    expect(o.syncs).toEqual([{ repo: "o/a", checkOnly: false }, { repo: "o/b", checkOnly: false }]);
    expect(o.launches.map((ls) => ls.map((l) => `${l.repo}#${l.issue}`))).toEqual([["o/b#2"]]);
    expect(o.state!.repos["o/a"].localSync).toMatchObject({ status: "diverged", detail: "diverged (fake)" });
    expect(o.state!.repos["o/b"].localSync).toMatchObject({ status: "in-sync" });
    expect(o.status!.localSync).toEqual({ "o/a": "diverged: diverged (fake)", "o/b": "in-sync: in-sync (fake)" });
  });
});

describe("tickOnce: launch outcome", () => {
  test("a refused launch ends the tick and reports the webhook error", () => {
    const o = out.refused;
    expect(o.ret).toBe(true);
    expect(o.status!.decision).toStartWith("the webhook refused a launch (HTTP 404 (hook_not_found)");
    expect(o.status!.decision).toEndWith("; 1 more held for the next tick");
    expect(o.status!.webhookError).toMatchObject({ status: 404, message: "hook_not_found", count: 1 });
    expect(JSON.stringify(o.status)).not.toContain("secret-token");
  });
  test("a successful launch lets the tick go on, and drops plan counts older than 14 days", () => {
    const o = out.launched;
    expect(o.ret).toBe(false);
    expect(o.status!.decision).toBe("launched 2 job(s)");
    expect("webhookError" in o.status!).toBe(false);
    expect(o.launches.map((ls) => ls.map((l) => `${l.repo}#${l.issue}`))).toEqual([["o/a#1", "o/b#2"]]);
    expect(o.state!.plansByDay).toEqual({ [days.recentDay]: 2 });
  });
});

describe("tickOnce: the live-checkout check", () => {
  test("runs right after the self-update, on the same IO, before the answer sync", () => {
    const o = out.launched;
    expect(o.calls.slice(0, 4)).toEqual(["loadConfig", "realSelfUpdateIO", "selfUpdateTick", "liveCheckoutTick"]);
    expect(o.calls.indexOf("liveCheckoutTick")).toBeLessThan(o.calls.indexOf("syncAnswers"));
  });
  test("records a checkout behind origin in state.liveCheckout, and the pass goes on to launch", () => {
    const o = out.liveBehind;
    expect(o.state!.liveCheckout).toMatchObject({ branch: "main", defaultBranch: "main", head: "1".repeat(40), target: "2".repeat(40), behind: 3, dirty: false });
    expect(o.state!.liveCheckout.behindSince).toBe(o.state!.liveCheckout.checkedAt);
    expect(Number.isFinite(Date.parse(o.state!.liveCheckout.checkedAt))).toBe(true);
    expect(o.status!.decision).toBe("launched 2 job(s)");
  });
  test("one that throws changes nothing about the pass", () => {
    const [a, b] = [out.launched, out.liveThrows];
    expect(b.threw).toBeNull();
    expect(b.ret).toBe(a.ret);
    expect(b.status!.decision).toBe(a.status!.decision);
    expect(b.launches).toEqual(a.launches);
    expect(b.state!.liveCheckout).toBeUndefined();
  });
  test("still runs while paused (it checks the pause itself), and the update that ended the tick skips it", () => {
    expect(out.paused.calls).toContain("liveCheckoutTick");
    expect(out.updated.calls).not.toContain("liveCheckoutTick");
  });
});

describe("tickOnce: one GitHub search per pass", () => {
  test("a pass that launches searches once, for all five labels, before the answer sync", () => {
    for (const o of [out.launched, out.multiLabel, out.syncBlocking, out.planBlocked]) {
      expect(o.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }]);
      expect(o.calls.filter((c) => c === "searchOpenIssuesByLabels")).toHaveLength(1);
      expect(o.calls.indexOf("searchOpenIssuesByLabels")).toBeLessThan(o.calls.indexOf("syncAnswers"));
    }
  });

  test("passes that end before selection still search only once", () => {
    for (const o of [out.hold, out.noWebhook, out.slotsBusy, out.quotaExhausted, out.maxWorkersZero, out.lowMemory, out.quotaUnknown])
      expect(o.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }]);
    expect(out.updated.searches).toEqual([]);
  });

  test("the decision bucket goes to the answer sync, the other buckets to selection unchanged, multi-label issues in each of theirs", () => {
    const o = out.multiLabel;
    expect(o.answersFrom.map((a) => a?.map(ref))).toEqual([["o/a#7"]]);
    expect(o.status!.queue).toEqual({ ready: 1, improvements: 2, stacked: 2, pausedRepos: ["o/b"] });
    // o/a#1 is stacked as well as an improvement, so the next one in o/a launches instead.
    expect(o.launches.flat().map((l) => `${l.mode} ${l.repo}#${l.issue}`)).toEqual(["task o/b#8", "implement o/a#10"]);
  });

  test("a pass that may have changed labels after its search (a changed decision issue, an umbrella closing an issue) searches the launch labels again", () => {
    const launched = (o: Out) => o.launches.flat().map((l) => `${l.mode} ${l.repo}#${l.issue}`);
    for (const o of [out.decidedReady, out.umbrellaClosed, out.decideFailed]) {
      expect(o.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }, { scopes: ["o"], labels: LAUNCH_LABELS }]);
      expect(o.status!.queue).toMatchObject({ ready: 1 });
      expect(launched(o)).toEqual(["task o/b#8"]);
    }
    expect(out.decidedReady.status!.decisionsRecorded).toEqual(["o/a#7"]);
    expect(out.syncFailed.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }, { scopes: ["o"], labels: LAUNCH_LABELS }]);
    // Nothing changed: one search, and the open decision issue stays ready.
    expect(out.undecidedReady.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }]);
    expect(launched(out.undecidedReady)).toEqual(["task o/a#7", "task o/b#8"]);
  });

  test("an answer that failed to record: retried, with the launch labels searched again, only once its 30 min are up", () => {
    const failure = (o: Out) => o.state!.decisionFailures?.["o/a#7"];
    // Not due: not fetched, one search, the failure left as it was.
    expect(out.retryNotDue.answerViews).toEqual([]);
    expect(out.retryNotDue.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }]);
    expect(failure(out.retryNotDue)).toMatchObject({ count: 1, error: "can't read o/a#7" });
    // Due: fetched and retried, searched again, and the second failure saved, not marked seen.
    expect(out.retryDue.answerViews).toEqual(["o/a#7"]);
    expect(out.retryDue.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }, { scopes: ["o"], labels: LAUNCH_LABELS }]);
    expect(failure(out.retryDue)).toMatchObject({ count: 2, error: "gh issue close 7 --repo o/a failed (1): HTTP 502" });
    expect(out.retryDue.state!.decisionSeen).toEqual({});
  });

  test("a decision that left the open list: looked at once, and an issue its answer freed launches in the same pass", () => {
    const o = out.closedWithAnswer;
    expect(o.answersFrom).toEqual([[]]);
    expect(o.answerViews).toEqual(["o/a#7"]);
    expect(o.status!.decisionsRecorded).toEqual(["o/a#7"]);
    expect(o.state!.decisionSeen).toEqual({});
    expect(o.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }, { scopes: ["o"], labels: LAUNCH_LABELS }]);
    expect(o.launches.flat().map((l) => `${l.mode} ${l.repo}#${l.issue}`)).toContain("implement o/a#1");
    for (const quiet of [out.leftExcluded, out.leftNotDue]) expect(quiet.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }]);
  });

  test("an excluded repo's decision issue goes neither to the answer sync nor triggers a second search", () => {
    expect(out.excludedDecision.answersFrom).toEqual([[]]);
    expect(out.excludedDecision.searches).toEqual([{ scopes: ["o"], labels: ALL_LABELS }]);
  });

  test("one search for every owner, each bucket holding every owner's issues", () => {
    const o = out.twoOwners;
    expect(o.searches).toEqual([{ scopes: ["o", "p"], labels: ALL_LABELS }]);
    expect(o.status!.queue).toMatchObject({ improvements: 2 });
  });
});

describe("tickOnce: a failed search", () => {
  test("skips the answer sync, throws when the pass needs the launch labels, and saves what the pass did before that", () => {
    const o = out.searchFailed;
    expect(o.threw).toBe("HTTP 403: secondary rate limit");
    expect(called(o, "syncAnswers", ...LAUNCHING)).toEqual([]);
    expect(called(o, "sweepWorktrees", "reap", "fetchQuota")).toEqual(["sweepWorktrees", "reap", "fetchQuota"]);
    expect(o.state!.repos["o/a"].cooldownUntil).toBe("2026-12-31T00:00:00.000Z");
    expect(o.status).toBeNull();
  });
});

describe("tickOnce: a failed search, then an early end", () => {
  test("paused: completes the pass (status, stuck worktree), then throws the search's error", () => {
    const o = out.searchFailedPaused;
    expect(o.threw).toBe("HTTP 403: secondary rate limit");
    expect(o.ret).toBeNull();
    expect(o.status!.decision).toBe("paused (agentctl resume to restart)");
    expect(o.state!.stuckWorktrees).toEqual([{ path: "/w/stuck", jobId: "20261201-0000-implement-a-1-stuk", error: "EACCES", since: o.status!.at }]);
    expect(called(o, "syncAnswers", "reap", ...LAUNCHING)).toEqual([]);
    expect(o.log.slice(-2)).toEqual(["decision sync failed: HTTP 403: secondary rate limit", "tick: paused (agentctl resume to restart)"]);
  });

  test("all slots busy: completes the pass (status, the reaper's cooldown), then throws the search's error", () => {
    const o = out.searchFailedSlotsBusy;
    expect(o.threw).toBe("HTTP 403: secondary rate limit");
    expect(o.status!.decision).toBe("all worker slots busy");
    expect(o.state!.repos["o/a"].cooldownUntil).toBe("2026-12-31T00:00:00.000Z");
    expect(o.state!.stuckWorktrees).toHaveLength(1);
    expect(called(o, "syncAnswers", ...LAUNCHING)).toEqual([]);
  });
});

describe("tickOnce: dry run", () => {
  test("writes neither status.json nor state.json and changes nothing outside, but checks local sync", () => {
    const o = out.dryRun;
    expect(o.ret).toBe(false);
    expect(o.status).toBeNull();
    expect(o.stateUnchanged).toBe(true);
    expect(o.printed).toMatchObject({ dryRun: true, decision: "would launch 2" });
    expect(called(o, "selfUpdateTick", "realSelfUpdateIO", "liveCheckoutTick", "syncAnswers", "sweepWorktrees", "reap", "launchAll")).toEqual([]);
    expect(o.syncs).toEqual([{ repo: "o/a", checkOnly: true }, { repo: "o/b", checkOnly: true }]);
  });
  test("searches once, for the launch labels only", () => {
    expect(out.dryRun.searches).toEqual([{ scopes: ["o"], labels: LAUNCH_LABELS }]);
    expect(out.dryRun.printed!.queue).toMatchObject({ improvements: 2 });
  });
});

describe("tickOnce: contributor repos", () => {
  test("a repo in contributorRepos is searched by its slug, not its owner's whole account, and its work launches", () => {
    expect(out.contributor.searches).toEqual([{ scopes: ["o", "team/moot"], labels: ALL_LABELS }]);
    expect(out.contributor.launches[0]).toContainEqual(expect.objectContaining({ mode: "implement", repo: "team/moot", issue: 5 }));
  });
  test("a pass that searches the launch labels again makes two searches, not two per scope", () => {
    expect(out.contributorRelabeled.searches).toEqual([{ scopes: ["o", "team/moot"], labels: ALL_LABELS }, { scopes: ["o", "team/moot"], labels: LAUNCH_LABELS }]);
  });
});

describe("tickOnce: the roadmap check", () => {
  test("a rate-limited issues read logs `roadmap check failed`, edits no vision issue, and the pass goes on", () => {
    const o = out.roadmapRateLimited;
    expect(o.threw).toBeNull();
    expect(o.log).toContain("roadmap check failed: roadmap issues read returned no data: no data");
    expect(o.log.filter((l) => l.startsWith("roadmap:"))).toEqual([]);
    expect(o.roadmapEdits).toEqual([]);
    expect(o.launches).toHaveLength(1);
  });
});

describe("tickOnce: a follow-up on a task PR", () => {
  test("an issue the owner put back to agent:ready while in agent:review launches a follow-up, outside the recent-job window", () => {
    const tasks = out.followUp.launches.flat().filter((l) => l.mode === "task");
    expect(tasks).toEqual([expect.objectContaining({ repo: "o/a", issue: 7, reason: "follow-up on agent PR", followUp: true })]);
  });
});

describe("tickOnce: saving state", () => {
  test("keeps what another writer saved to state.json during the pass", () => {
    const o = out.merge;
    expect(o.status!.decision).toBe("launched 2 job(s)");
    expect(o.state!.repos["o/b"].lastPlanIssue).toBe(42);
    expect(o.state!.repos["o/z"]).toEqual({ cooldownUntil: "2026-12-31T00:00:00.000Z" });
    // ...and the pass's own changes.
    expect(o.state!.quotaUnknownSince).toBe(o.status!.at);
    expect(o.state!.repos["o/a"].localSync.status).toBe("in-sync");
    expect(o.state!.repos["o/b"].localSync.status).toBe("in-sync");
  });
});

describe("tickOnce: the machine was off or asleep (#122)", () => {
  const [RUN, PLAN, LAUNCHED] = ["20261206-1230-implement-a-102-beat", "20261206-1230-plan-b-plan", "20261206-1329-implement-c-5-lnch"];
  const BACK = "2026-12-07T09:46:10.000Z";
  const downLines = (o: Out) => o.log.filter((l) => l.startsWith("pump was down"));

  test("the first pass after the gap stalls nothing, touches no workspace, label or cooldown, and records the resume", () => {
    const o = machineOff[0]!;
    expect(o.calls).toContain("reap");
    expect(o.jobs).toEqual({ [RUN]: "running", [PLAN]: "running", [LAUNCHED]: "launched" });
    expect(o.reaped).toEqual([]);
    expect(o.state!.repos["o/b"]?.cooldownUntil).toBeUndefined();
    expect(o.state).toMatchObject({ lastPassAt: BACK, pumpResumedAt: BACK });
  });
  test("it logs the gap and the active jobs once, not again on the next passes", () => {
    expect(downLines(machineOff[0]!)).toEqual(["pump was down 1216 min (last pass 2026-12-06T13:30:10.000Z); 3 active job(s) get a fresh heartbeat window"]);
    for (const o of machineOff.slice(1)) {
      expect(downLines(o)).toEqual([]);
      expect(o.state).toMatchObject({ lastPassAt: o.status!.at, pumpResumedAt: BACK });
    }
  });
  test("a launched job gets launchTimeoutMinutes from the resume", () => {
    expect(machineOff.map((o) => o.jobs[LAUNCHED])).toEqual(["launched", "launched", ...Array(6).fill("stalled")]);
    expect(machineOff[2]!.reaped).toEqual([`remove ${LAUNCHED}`, "labels o/c#5 + -agent:working"]); // no attempt, so no comment (#139)
  });
  test("running jobs that never beat again are stalled once staleMinutes pass after the resume, with the usual effects", () => {
    for (const id of [RUN, PLAN]) expect(machineOff.map((o) => o.jobs[id!])).toEqual([...Array(7).fill("running"), "stalled"]);
    expect(machineOff[7]!.reaped.sort()).toEqual([
      `comment o/a#102 🤖 Agent job \`${RUN}\` stalled (no heartbeat for 60 min). It will be retried.`,
      "labels o/a#102 + -agent:working", `remove ${RUN}`, `remove ${PLAN}`,
    ].sort());
    expect(machineOff[7]!.state!.repos["o/b"].cooldownUntil).toBe("2026-12-07T16:56:10.000Z");
  });
  test("with no active jobs the gap is recorded but not logged; a dry run records and logs nothing", () => {
    expect(downLines(out.machineOffIdle)).toEqual([]);
    expect(out.machineOffIdle.state).toMatchObject({ lastPassAt: BACK, pumpResumedAt: BACK });
    expect(out.machineOffDryRun.stateUnchanged).toBe(true);
    expect(downLines(out.machineOffDryRun)).toEqual([]);
  });
  test.each(["10 min", "15 min", "20 min", "no previous pass", "malformed times", "times in the future", "an older resume"])("%s: no gap, so a job silent for 61 min is stalled", (key) => {
    const o = gaps[key]!;
    expect(o.threw).toBeNull();
    expect(o.jobs[RUN!]).toBe("stalled");
    expect(downLines(o)).toEqual([]);
    expect(o.state!.lastPassAt).toBe(BACK);
  });
  test("a gap just over two timer intervals counts as downtime", () => {
    expect(gaps["21 min"]!.jobs[RUN!]).toBe("running");
    expect(gaps["21 min"]!.state!.pumpResumedAt).toBe(BACK);
  });
  test.each(["paused", "not configured", "held by self-update", "updated by self-update", "throwing", "throwing on its config"])("%s: such passes record their time, so a run of them isn't downtime", (key) => {
    const { passes, last } = earlyEnds[key]!;
    expect(passes.map((o) => o.state!.lastPassAt)).toEqual(["09:06", "09:16", "09:26", "09:36"].map((t) => `2026-12-07T${t}:10.000Z`));
    for (const o of passes) {
      expect(o.threw !== null).toBe(key.startsWith("throwing"));
      expect(o.jobs[RUN!]).toBe("running");
    }
    expect(last.state!.pumpResumedAt).toBeUndefined();
    expect(last.jobs[RUN!]).toBe("stalled");
  });
});

describe("tickOnce: a pass that throws after the reaper", () => {
  const COOLDOWN = "2026-12-31T00:00:00.000Z";
  test.each([
    ["the launch labels' second search", "throwResearch", "launch label search failed"],
    ["the check on a plan's last filed issue", "throwIssueView", "issueView failed"],
    ["the local checkout sync", "throwSync", "syncLocalCheckout failed"],
    ["launchAll", "throwLaunch", "ensureLabels failed"],
  ])("throwing from %s still saves the reaper's plan cooldown, and the error goes on unchanged", (_what, key, error) => {
    const o = out[key]!;
    expect(o.threw).toBe(error);
    expect(o.ret).toBeNull();
    expect(o.calls).toContain("reap");
    expect(o.state!.repos["o/r"].cooldownUntil).toBe(COOLDOWN);
    // status.json is still written only by a pass that completes.
    expect(o.status).toBeNull();
  });
  test("each scenario throws where it says: the second search, the first issue check, the first sync, the second launch", () => {
    expect(out.throwResearch.searches).toHaveLength(2);
    expect(out.throwIssueView.issueViews).toEqual(["o/a#5"]);
    expect(out.throwSync.syncs).toHaveLength(1);
    expect(called(out.throwLaunch, "launchAll")).toEqual(["launchAll"]);
  });
  test("a plan that launched before a later launch threw keeps its plan turn and daily count", () => {
    const o = out.throwLaunch;
    expect(o.state!.repos["o/a"].lastPlannedAt).toEqual(expect.any(String));
    expect(Object.values(o.state!.plansByDay)).toEqual([1]);
    expect(o.state!.repos["o/a"].labelsVersion).toEqual(expect.any(Number));
    // ...and the local sync results of the same pass.
    expect(o.state!.repos["o/a"].localSync.status).toBe("in-sync");
  });
  test("keeps what another writer saved to state.json during the throwing pass, also in a repo entry the pass added", () => {
    const o = out.throwLaunch;
    expect(o.state!.repos["o/b"].lastPlanIssue).toBe(42);
    expect(o.state!.repos["o/a"]).toMatchObject({ lastPlanIssue: 43, lastPlannedAt: expect.any(String) });
  });
  test("a dry run that throws writes nothing", () => {
    const o = out.throwDryRun;
    expect(o.threw).toBe("syncLocalCheckout failed");
    expect(o.stateUnchanged).toBe(true);
    expect(o.status).toBeNull();
    expect(called(o, "reap")).toEqual([]);
  });
});

// tick() around a pass that throws: tests/fixtures/tick-failure.ts, in its own process on a scratch state folder.
describe("tick: a pass that throws", () => {
  type Step = { threw: string | null; tickFailure: { since: string; lastAt: string; count: number; error: string } | null; hasKey: boolean; log: string[]; lockLeft: boolean };
  let f: Record<string, Step> & { recordedText: string; kickedPasses: number; statusAfterLowMemory: Record<string, any> };
  beforeAll(() => {
    const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "tick-failure.ts")], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "tick-failure-test-")) }, stdout: "pipe", stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    f = JSON.parse(p.stdout.toString());
  });
  const CLEANED = "gh search issues --owner o --label agent:ready --state open --json repository,number failed (1): HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again; see <url> for more. (<url> request ID ABCD:1234";

  test("logs one `tick failed:` line, records tickFailure, rethrows (so the process exits non-zero) and releases the lock", () => {
    const s = f.first;
    expect(s.threw).toStartWith("gh search issues --owner o");
    expect(s.log).toEqual([`tick failed: ${CLEANED}`]);
    expect(s.tickFailure).toEqual({ since: s.tickFailure!.lastAt, lastAt: s.tickFailure!.lastAt, count: 1, error: CLEANED });
    expect(s.lockLeft).toBe(false);
  });

  test("failures in a row keep since and add up, whatever was thrown", () => {
    expect(f.second.tickFailure).toMatchObject({ since: f.first.tickFailure!.since, count: 2, error: CLEANED });
    expect(f.second.tickFailure!.lastAt > f.first.tickFailure!.lastAt).toBe(true);
    expect(f.third.threw).toBe("not an Error");
    expect(f.third.tickFailure).toMatchObject({ since: f.first.tickFailure!.since, count: 3, error: "not an Error" });
    expect(f.third.log).toEqual(["tick failed: not an Error"]);
    expect(f.third.lockLeft).toBe(false);
  });

  test("a dry run that throws records and logs nothing, but still throws", () => {
    expect(f.dryRun).toEqual({ threw: expect.stringContaining("secondary rate limit"), tickFailure: null, hasKey: false, log: [], lockLeft: false });
  });

  // Before #94 an early end cleared the failure, so a logged-out gh or a lasting rate limit hid while every slot was busy.
  const EARLY_ENDS: [string, string][] = [
    ["pausedPass", "paused (agentctl resume to restart)"],
    ["slotsBusyPass", "all worker slots busy"],
    ["quotaExhaustedPass", "quota exhausted, waiting: weekly budget used up"],
    ["maxWorkersZeroPass", "maxWorkers is 0, so nothing launches"],
    ["holdPass", "holding launches to update to bbbbbbb"],
    ["lowMemoryPass", "low memory: 1000 MB free (< 1500)"],
  ];
  test("a pass whose search failed and that then ends early records the failure (each early end), not clears it", () => {
    EARLY_ENDS.forEach(([key, decision], i) => {
      const s = f[key];
      expect(s.threw).toStartWith("gh search issues --owner o");
      expect(s.tickFailure).toMatchObject({ since: f.first.tickFailure!.since, count: 4 + i, error: CLEANED });
      expect(s.lockLeft).toBe(false);
      // The pass still completes and says the answer sync didn't run; then tick() logs the failure as for a thrown pass.
      expect(s.log).toEqual([`decision sync failed: ${CLEANED}`, `tick: ${decision}`, `tick failed: ${CLEANED}`]);
    });
    for (const [a, b] of EARLY_ENDS.slice(1).map(([k], i) => [f[EARLY_ENDS[i][0]], f[k]])) expect(b.tickFailure!.lastAt > a.tickFailure!.lastAt).toBe(true);
    // ...and writes its status.
    expect(f.statusAfterLowMemory.decision).toBe("low memory: 1000 MB free (< 1500)");
  });

  test("the next pass whose search succeeds clears it: an early end (paused), or a normal one; a dry run leaves it", () => {
    expect(f.pausedSearchOk).toMatchObject({ threw: null, tickFailure: null, hasKey: false, lockLeft: false });
    expect(f.pausedSearchOk.log).toEqual(["tick: paused (agentctl resume to restart)"]);
    expect(f.dryRunAfter.tickFailure).toMatchObject({ count: 1 });
    expect(f.completed).toMatchObject({ threw: null, tickFailure: null, hasKey: false, lockLeft: false });
  });

  test("a pass that completes ends the run, even when a kicked pass in the same tick then throws", () => {
    const s = f.kickedFailure;
    expect(f.kickedPasses).toBe(2);
    expect(s.threw).toBe("second pass failed");
    expect(s.tickFailure).toMatchObject({ count: 1, error: "second pass failed" });
    expect(s.tickFailure!.since).toBe(s.tickFailure!.lastAt);
  });

  test("no URL reaches state.json or pump.log", () => {
    expect(f.recordedText).toContain("tick failed:");
    expect(f.recordedText).not.toContain("://");
    expect(f.recordedText).not.toContain("secret");
  });
});

// When tick() takes a kick to have come: kickedAt reads a KICK file at a path it's given, so this one is in a temp folder.
describe("tickOnce: clearing a stale agent:working (#110)", () => {
  const CLEARED = "cleared stale agent:working on o/a#1 (no active job)";
  const EDITS = ["o/a#1 + -agent:working", "o/a#6 +agent:needs-human -agent:working", "o/d#7 + -agent:working,agent:ready", "o/d#8 + -agent:working"];
  test("clears it, once each, from the issues no job is working on, after the reaper, and logs it", () => {
    const o = out.heal;
    expect([...o.labelEdits].sort()).toEqual(EDITS);
    expect(o.log).toContain(CLEARED);
    expect(o.calls.indexOf("editLabels")).toBeGreaterThan(o.calls.indexOf("reap"));
    expect(o.calls.lastIndexOf("editLabels")).toBeLessThan(o.calls.indexOf("fetchQuota"));
  });
  test("leaves it on an issue with a running or launched job, one whose job ended within the grace window, and in a repo the pump doesn't work in", () => {
    for (const ref of ["o/b#2", "o/a#3", "o/c#4", "o/x#5"]) expect(out.heal.labelEdits.filter((e) => e.startsWith(`${ref} `))).toEqual([]);
  });
  test("makes the edit the lost cleanup meant: the attempt cap's agent:needs-human with its note, a finished task's old agent:ready", () => {
    const o = out.heal;
    expect(o.log).toContain("cleared stale agent:working on o/a#6 (no active job; added agent:needs-human)");
    expect(o.log).toContain("cleared stale agent:working on o/d#7 (no active job; removed agent:ready)");
    expect(o.comments).toEqual([expect.stringMatching(/^o\/a#6 🤖 Agent job `20261207-0100-implement-a-6-try2` was attempt 2 of 2, so the pipeline has stopped retrying.*Remove `agent:needs-human`/)]);
  });
  test("selection then picks up what is free again, and not what the cap stopped or the old approval was", () => {
    // o/a#6 carries agent:needs-human, o/d#7 lost its agent:ready; o/d#8 is the owner's follow-up request.
    expect(out.heal.launches).toEqual([[
      expect.objectContaining({ mode: "task", repo: "o/d", issue: 8, followUp: true }),
      expect.objectContaining({ mode: "implement", repo: "o/a", issue: 1 }),
    ]]);
    // And on a later tick, when GitHub's search no longer shows the label.
    expect(out.healNextTick.launches).toEqual([[expect.objectContaining({ mode: "implement", repo: "o/a", issue: 1 })]]);
    expect(out.healNextTick.labelEdits).toEqual([]);
  });
  test("a failed removal is logged, doesn't fail or end the pass, and the issue stays skipped until a later tick clears it", () => {
    const o = out.healFails;
    expect(o.threw).toBeNull();
    expect([...o.labelEdits].sort()).toEqual(EDITS);
    expect(o.log).toContain("couldn't clear stale agent:working on o/a#1: label edit on o/a#1 failed: HTTP 403: You have exceeded a secondary rate limit");
    expect(o.log).not.toContain(CLEARED);
    expect(o.comments).toEqual([]);
    expect(o.status!.decision).toStartWith("nothing to launch");
    expect(o.launches).toEqual([[]]);
  });
  test("runs while every slot is busy too", () => {
    expect(out.healBusy.status!.decision).toBe("all worker slots busy");
    expect([...out.healBusy.labelEdits].sort()).toEqual(EDITS);
  });
  test("a finished task's agent:ready comes off only if a fresh read still shows the old approval", () => {
    expect(out.heal.issueViews).toEqual(["o/d#7"]);
    const raced = out.healTaskRaced;
    expect([...raced.labelEdits].sort()).toEqual(EDITS.map((e) => (e.startsWith("o/d#7 ") ? "o/d#7 + -agent:working" : e)));
    // The owner's follow-up request, as GitHub now has it (the older of the two follow-ups in o/d).
    expect(raced.launches).toEqual([[
      expect.objectContaining({ mode: "task", repo: "o/d", issue: 7, followUp: true }),
      expect.objectContaining({ mode: "implement", repo: "o/a", issue: 1 }),
    ]]);
  });
  test("a finished task whose agent:ready the owner removed since the search isn't launched from the search's results", () => {
    const o = out.healTaskRevoked;
    expect([...o.labelEdits].sort()).toEqual(EDITS.map((e) => (e.startsWith("o/d#7 ") ? "o/d#7 + -agent:working" : e)));
    expect(o.launches[0]!.map((l) => `${l.repo}#${l.issue}`)).toEqual(["o/d#8", "o/a#1"]);
  });
  test("an unreadable issue is left for a later tick, and a stop note that fails to post is logged", () => {
    const o = out.healTaskUnreadable;
    expect(o.threw).toBeNull();
    expect([...o.labelEdits].sort()).toEqual(EDITS.filter((e) => !e.startsWith("o/d#7 ")));
    expect(o.log).toContain("couldn't read o/d#7 to clear its stale agent:working; trying again next tick");
    expect(o.log).toContain("stop note on o/a#6 failed: comment on o/a#6 failed: HTTP 403: Resource not accessible");
    expect(o.launches[0]!.map((l) => `${l.repo}#${l.issue}`)).toEqual(["o/d#8", "o/a#1"]);
  });
  test("a job record that can't be read stops the heal for the tick: it could be a running job's", () => {
    const o = out.healUnreadableJob;
    expect(o.threw).toBeNull();
    expect(o.labelEdits).toEqual([]);
    expect(o.log.some((l) => l.startsWith("stale agent:working check skipped: job record 20261208-0000-implement-a-9-torn.json isn't valid JSON"))).toBe(true);
  });
  test("each search result keeps its own labels through the heal, so one that saw agent:needs-human isn't launched", () => {
    const o = out.healSnapshots;
    expect(o.labelEdits).toEqual(["o/a#1 + -agent:working"]);
    expect(o.searches).toHaveLength(1);
    expect(o.launches).toEqual([[]]);
  });
  test("an issue the heal marks agent:stacked counts toward the stack cap in the same pass (#141)", () => {
    const o = out.healStackCap;
    expect(o.labelEdits).toEqual(["o/a#3 +agent:stacked -", "o/a#3 + -agent:working"]);
    expect(o.launches).toEqual([[expect.objectContaining({ mode: "plan", repo: "o/b" })]]);
  });
  test("a dry run changes nothing", () => {
    expect(out.healDryRun.labelEdits).toEqual([]);
    expect(out.healDryRun.comments).toEqual([]);
    expect(out.healDryRun.printed!.launches).toEqual([]);
  });
});

describe("kickedAt", () => {
  const dir = mkdtempSync(join(tmpdir(), "kicked-at-test-"));
  const kickFile = (name: string, text: string, mtime: Date) => {
    const p = join(dir, name);
    writeFileSync(p, text);
    utimesSync(p, mtime, mtime);
    return p;
  };

  test("the ISO time kick() writes wins over an older mtime", () => {
    // The race this fixes: the kernel's coarse file clock stamps KICK a few ms before the time written into it.
    const p = kickFile("lagging", "2026-12-05T01:00:00.007Z", new Date("2026-12-05T01:00:00.000Z"));
    expect(kickedAt(p)).toBe(Date.parse("2026-12-05T01:00:00.007Z"));
    expect(kickedAt(p)).toBeGreaterThan(statSync(p).mtimeMs);
  });
  test("surrounding whitespace is fine", () => {
    expect(kickedAt(kickFile("newline", "2026-12-05T01:00:00.000Z\n", new Date(0)))).toBe(Date.parse("2026-12-05T01:00:00.000Z"));
  });
  test("unparseable contents fall back to the mtime, as for an old or hand-made KICK", () => {
    const mtime = new Date("2026-12-05T02:00:00.000Z");
    for (const [name, text] of [["empty", ""], ["word", "now"], ["number", "12"], ["bad-date", "2026-13-45T99:00:00.000Z"]]) {
      const p = kickFile(name, text, mtime);
      expect(kickedAt(p)).toBe(statSync(p).mtimeMs);
      expect(kickedAt(p)).toBe(mtime.getTime());
    }
  });
  test("no KICK file gives 0", () => {
    expect(kickedAt(join(dir, "missing"))).toBe(0);
  });
});

describe("tickOnce: T3 takes launches but no worker starts (#139)", () => {
  const at = (min: number) => new Date(notStarting.now + min * 60_000).toISOString().slice(0, 16).replace("T", " ");
  const HOLD = (n: string) => `holding launches: the last ${n} never started a worker in T3; `;
  const WAITING = "waiting to see whether the one now launched does";

  test("over 4 repos: full width until it's seen, then a hold, one probe, a hold while it's unclaimed, a longer hold, and full width after a claim", () => {
    const s = notStarting.steps;
    expect(s.map((o) => o.launched)).toEqual([["o/a#1", "o/b#2", "o/c#3"], [], [], ["o/a#1"], [], [], ["o/a#1"], ["o/b#2", "o/c#3"]]);
    expect(s.map((o) => o.status!.decision)).toEqual([
      "launched 3 job(s)",
      `${HOLD("3 launches")}next probe at ${at(80)} UTC`, // all 3 reaped at +20 min
      `${HOLD("3 launches")}next probe at ${at(80)} UTC`,
      "launched 1 job(s) (one at a time, as a probe: the last 3 launches never started a worker in T3)",
      `${HOLD("3 launches")}${WAITING}`,
      `${HOLD("4 launches")}next probe at ${at(220)} UTC`, // reaped at +100 min
      "launched 1 job(s) (one at a time, as a probe: the last 4 launches never started a worker in T3)",
      "launched 2 job(s)", // the probe's worker claimed it and runs in the third slot
    ]);
    // The hold is logged, and no attempt, cap or comment came of any of it.
    expect(s[1]!.log).toContain(`tick: ${s[1]!.status!.decision}`);
    expect(JSON.stringify(s.map((o) => [o.labelEdits, o.comments, o.state!.repos]))).not.toMatch(/needs-human|cooldownUntil|stalled/);
  });
  test.each(["task", "implement", "plan"])("a %s job waits for the backoff and then goes out alone", (mode) => {
    const { early, due } = notStarting.modes[mode]!;
    expect(early).toMatchObject({ launches: [], launched: [] });
    expect(early.status!.decision).toStartWith(HOLD("2 launches"));
    expect(due.launches.flat().map((l) => l.mode)).toEqual([mode]);
  });
  test("after a single one the next pass launches just one, without a wait", () => {
    expect(notStarting.once.launched).toEqual(["o/a#1"]);
    expect(notStarting.once.status!.decision).toContain("as a probe: the last launch never started");
  });
  test("a dry run shows the hold too", () => {
    expect(notStarting.dryRun.printed!.decision).toStartWith(HOLD("2 launches"));
    expect(notStarting.dryRun.stateUnchanged).toBe(true);
  });
  test("the heal only takes agent:working off when the last job never started, whatever older attempts there are", () => {
    const [never, claimed] = notStarting.healed;
    expect(never).toMatchObject({ labelEdits: ["o/a#1 + -agent:working"], comments: [] });
    expect(claimed!.labelEdits).toEqual(["o/a#1 +agent:needs-human -agent:working"]);
    expect(claimed!.comments).toHaveLength(1);
  });
});

describe("tickOnce: T3's copies of the schedule prompts (#147)", () => {
  const iso = (min: number) => new Date(loginNow + min * 60_000).toISOString();
  const outdated = (min: number) => ({ "Agent digest": { "outdated prompt": iso(min) } });

  test("an old digest prompt is recorded with its start, kept while paused, and launches go on", () => {
    expect(schedules.outdated.state!.t3Schedules).toEqual(outdated(0));
    expect(schedules.outdated.status!.decision).toBe("launched 1 job(s)");
    expect(schedules.again.status!.decision).toBe("paused (agentctl resume to restart)");
    expect(schedules.again.state!.t3Schedules).toEqual(outdated(0));
    expect(faultsFrom(schedules.again.status!, schedules.again.state as any, [], loginNow + 600_000).map((f) => f.kind)).toEqual(["t3-schedule"]);
  });
  test("a dry run neither reads nor records", () => {
    expect(schedules.dryRun.stateUnchanged).toBe(true);
    expect(called(schedules.dryRun, "t3Schedules")).toEqual([]);
  });
  test("t3ScheduleCheck false drops the record without reading T3; on again, it starts over", () => {
    expect(schedules.off.state).not.toHaveProperty("t3Schedules");
    expect(called(schedules.off, "t3Schedules")).toEqual([]);
    expect(schedules.backOn.state!.t3Schedules).toEqual(outdated(30));
  });
  test("T3's state unreadable: no record, launches as before; a check that throws doesn't end the pass", () => {
    expect(schedules.unknown.state).not.toHaveProperty("t3Schedules");
    for (const o of [schedules.unknown, schedules.throwing]) {
      expect(o.threw).toBeNull();
      expect(o.status!.decision).toBe("launched 1 job(s)");
    }
    expect(schedules.throwing.log).toContain("T3 schedule check failed: boom");
  });
  test("the pass after the prompt matches clears it", () => {
    expect(schedules.fixed.state).not.toHaveProperty("t3Schedules");
  });
  test("neither prompt text nor the webhook's token or secret is left anywhere", () => {
    expect(JSON.stringify(schedules)).not.toMatch(/MARKER|Run `agentctl digest`/);
  });
});

describe("tickOnce: this machine's Claude sign-in (#125)", () => {
  const HELD = "holding launches: this machine's Claude sign-in has ended (run `claude auth login`)";
  const iso = (hours: number) => new Date(loginNow + hours * 3_600_000).toISOString();
  const fault = (o: Out, now = loginNow) => faultsFrom(o.status ?? { at: iso(0) }, o.state as any, [], now).find((f) => f.kind === "claude-login");
  const launched = (o: Out) => o.launches.flat().map((l) => `${l.mode} ${l.repo}`);

  test.each(["later", "soon", "noDate", "unknown", "switchedOff", "renewed", "pastThenUnknown"])("%s: launches go on", (key) => {
    const o = login[key]!;
    expect(o.status!.decision).toBe("launched 1 job(s)");
    expect(launched(o)).toEqual(["implement o/a"]);
    expect(Object.keys(o.jobs)).toHaveLength(1);
    expect(o.launchLabels).toEqual(["o/a#1 +agent:working"]);
  });

  test("a plan turn that would launch is taken only while signed in: an ended sign-in uses neither the turn nor the daily count", () => {
    const [ok, past] = [login.planLater!, login.planPast!];
    expect(launched(ok)).toEqual(["plan o/a"]);
    expect(ok.state!.repos["o/a"].lastPlannedAt).toEqual(expect.any(String));
    expect(Object.values(ok.state!.plansByDay)).toEqual([2, 1]);
    expect(past).toMatchObject({ jobs: {}, launches: [] });
    expect(past.state!.repos["o/a"]?.lastPlannedAt).toBeUndefined();
    expect(past.state!.plansByDay).toEqual({ [days.recentDay]: 2 });
  });

  test.each([["its end date has passed, though the CLI still says loggedIn: true", "past"], ["signed out (exit code 1)", "signedOut"]])("%s: launches nothing and uses nothing up, while the answer sync and the reaper still run", (_what, key) => {
    const o = login[key]!;
    expect(o).toMatchObject({ ret: false, threw: null, jobs: {}, labelEdits: [], launchLabels: [], comments: [] });
    expect(o.status!.decision).toBe(HELD);
    expect(called(o, ...LAUNCHING)).toEqual([]);
    expect(called(o, "syncAnswers", "sweepWorktrees", "reap", "reconcileUmbrellas", "fetchQuota")).toHaveLength(5);
    expect(fault(o)!.title).toBe("This machine's Claude sign-in has ended, and launches are held");
    expect(fault(o)).not.toHaveProperty("severity");
  });

  test("the hold keeps its start over later passes, and the probe runs once per pass", () => {
    expect(login.past!.state!.claudeLogin).toEqual({ endsAt: iso(-1), heldSince: iso(0) });
    expect(login.pastAgain!.status!.decision).toBe(HELD);
    expect(login.pastAgain!.state!.claudeLogin).toEqual({ endsAt: iso(-1), heldSince: iso(0) });
    for (const o of Object.values(login)) expect(o.calls.filter((c) => c === "claudeLogin")).toHaveLength(1);
  });

  test.each([["before the probe", "endsBeforeProbe"], ["after the probe, while the pass works", "endsMidPass"]])("a sign-in that ends during the pass, %s, launches nothing", (_when, key) => {
    const o = login[key]!;
    expect(o).toMatchObject({ jobs: {}, launchLabels: [], launches: [] });
    expect(o.status!.decision).toBe(HELD);
    expect(o.syncs).toHaveLength(key === "endsMidPass" ? 1 : 0);
    expect(o.state!.claudeLogin).toEqual({ endsAt: iso(5 / 60), heldSince: iso(10 / 60) });
  });

  test("a new sign-in clears the hold and the fault by itself", () => {
    expect(login.renewed!.state!.claudeLogin).toEqual({ endsAt: iso(24 * 30) });
    expect(fault(login.renewed!)).toBeUndefined();
  });

  test("71h left warns, 73h doesn't; no end date or an unreadable answer records nothing", () => {
    expect(fault(login.soon!)).toMatchObject({ severity: "warn" });
    expect(fault(login.later!)).toBeUndefined();
    for (const key of ["noDate", "unknown"]) expect(login[key]!.state).not.toHaveProperty("claudeLogin");
  });

  test("an unreadable answer after a recorded end: the fault follows the recorded date and says nothing is held", () => {
    const f = fault(login.pastThenUnknown!)!;
    expect(f).toMatchObject({ title: "This machine's Claude sign-in has ended", since: iso(-1) });
    expect(f.detail).toContain("launches aren't held");
  });

  test("claudeLoginHold false: no hold, but the fault still shows", () => {
    expect(fault(login.switchedOff!)).toMatchObject({ title: "This machine's Claude sign-in has ended", detail: expect.stringContaining("claudeLoginHold is false") });
  });

  test("read while paused too, reported by a dry run that saves nothing, and a self-update's hold keeps its own reason", () => {
    expect(login.paused!.status!.decision).toBe("paused (agentctl resume to restart)");
    expect(fault(login.paused!)).toBeDefined();
    expect(login.dryRun!.printed!.decision).toBe(HELD);
    expect(login.dryRun!.stateUnchanged).toBe(true);
    expect(login.selfUpdateHold!.status!.decision).toBe("holding launches to update to bbbbbbb");
  });

  test("nothing else from the CLI's output reaches state.json, status.json, pump.log, the job records or a fault", () => {
    expect(JSON.stringify([login, Object.values(login).map((o) => fault(o))])).not.toContain("MARKER");
  });
});
