import { describe, expect, test } from "bun:test";
import type { Attention } from "../src/attention";
import { faultsFrom, PUMP_STALE_MINUTES, type PipelineFault } from "../src/faults";
import { localSignals, signalLines, tickLine, type LocalSignals } from "../src/status";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const sig = (over: Partial<LocalSignals>): LocalSignals => ({ faults: [], holds: [], holdErrors: [], ...over });
const fault = (kind: PipelineFault["kind"], title: string, action: string): PipelineFault => ({ kind, title, action, detail: "d" });

describe("agentctl status: last tick", () => {
  test("a fresh tick prints exactly what it printed before", () => {
    const s = { at: minsAgo(5), decision: "launched 1 job" };
    expect(tickLine(s, faultsFrom(s, {}, [], NOW))).toBe(`last tick ${s.at}: launched 1 job`);
    expect(tickLine({}, [])).toBe("last tick never: -");
  });

  test("a tick older than PUMP_STALE_MINUTES is marked stale", () => {
    const fresh = { at: minsAgo(PUMP_STALE_MINUTES), decision: "idle" };
    expect(tickLine(fresh, faultsFrom(fresh, {}, [], NOW))).toBe(`last tick ${fresh.at}: idle`);
    const stale = { at: minsAgo(PUMP_STALE_MINUTES + 1), decision: "idle" };
    expect(tickLine(stale, faultsFrom(stale, {}, [], NOW))).toBe(`last tick ${stale.at} (STALE: the pump isn't ticking): idle`);
  });

  test("no status.json: `never`, unmarked (the faults section says it)", () => {
    expect(tickLine({}, faultsFrom({}, {}, [], NOW))).toBe("last tick never: -");
  });
});

describe("agentctl status: faults and holds", () => {
  test("none: no extra lines", () => {
    expect(signalLines(sig({}))).toEqual([]);
  });

  test("faults and holds: a section each, one line per item (title — action)", () => {
    const holds: Attention[] = [{ kind: "local-checkout", repo: "octo/app", title: "Local checkout out of sync with origin", action: "Reconcile it" }];
    expect(signalLines(sig({ faults: [fault("pump-not-ticking", "The pump isn't ticking", "Check the timer")], holds }))).toEqual([
      "faults:",
      "  The pump isn't ticking — Check the timer",
      "on hold:",
      "  octo/app: Local checkout out of sync with origin — Reconcile it",
    ]);
    expect(signalLines(sig({ holds }))[0]).toBe("on hold:");
  });

  test("read errors are listed first in their section", () => {
    const holds: Attention[] = [{ kind: "local-checkout", repo: "octo/app", title: "T", action: "A" }];
    expect(signalLines(sig({ faultError: "couldn't read the pipeline's state (x)", holdErrors: ["couldn't read ci-blocked.json (y)"], holds }))).toEqual([
      "faults:", "  couldn't read the pipeline's state (x)", "on hold:", "  couldn't read ci-blocked.json (y)", "  octo/app: T — A",
    ]);
  });

  test("localSignals never throws: a damaged input hides only what it feeds", () => {
    const repos = { "octo/app": { localSync: { status: "diverged", detail: "d", at: minsAgo(10) } } };
    const s = localSignals({ status: () => ({ at: minsAgo(45) }), state: { repos }, jobs: () => { throw new Error("bad job"); }, ciBlocked: () => null as any, now: NOW });
    expect(s.faultError).toBe("couldn't read the pipeline's state (bad job)");
    expect(s.faults).toEqual([]);
    expect(s.holdErrors).toEqual(["couldn't read ci-blocked.json (not a JSON object)"]);
    expect(s.holds.map((a) => a.repo)).toEqual(["octo/app"]);
  });

  test("localSignals: the digest's faults without self-update, and the local holds", () => {
    const SHA = "b".repeat(40);
    const { faults, holds, faultError, holdErrors } = localSignals({
      status: () => ({ at: minsAgo(45) }),
      state: {
        selfUpdate: { target: SHA, since: minsAgo(30), failed: { target: SHA, from: "a".repeat(40), step: "bun test", at: minsAgo(30) } } as any,
        repos: { "octo/app": { localSync: { status: "diverged", detail: "d", at: minsAgo(10) } }, "octo/skip": { localSync: { status: "error", detail: "e", at: minsAgo(10) } } },
      },
      jobs: () => [],
      ciBlocked: () => ({ "octo/ci": { lastSeen: minsAgo(60) }, "octo/old": { lastSeen: minsAgo(5 * 24 * 60) } }),
      now: NOW,
      excluded: (r) => r === "octo/skip",
    });
    expect(faults.map((f) => f.kind)).toEqual(["pump-not-ticking"]);
    expect(holds.map((a) => `${a.kind} ${a.repo}`)).toEqual(["local-checkout octo/app", "ci-blocked octo/ci"]);
    expect([faultError, holdErrors]).toEqual([undefined, []]);
  });

  test("localSignals: an owner answer that keeps failing to record lists decision-unrecorded under faults, with the decide command", () => {
    const decisionFailures = { "octo/app#9": { since: minsAgo(45), lastAt: minsAgo(15), count: 2, error: "gh issue close 9 failed (1): HTTP 502" } };
    const { faults } = localSignals({ status: () => ({ at: minsAgo(5) }), state: { repos: {}, decisionFailures } as any, jobs: () => [], ciBlocked: () => ({}), now: NOW });
    expect(signalLines(sig({ faults }))).toEqual([
      "faults:",
      "  Your answer on decision octo/app#9 isn't recorded — Record it by hand with `agentctl decide octo/app#9 \"<your answer>\"` (last error: gh issue close 9 failed (1): HTTP 502)",
    ]);
  });

  test("localSignals: Codex reviews that keep failing list codex-review-failing under faults, with its action", () => {
    const codexReview = { failure: { since: minsAgo(300), lastAt: minsAgo(20), count: 3, exit: 1, viaProxy: false, error: "Error: model gpt-x does not exist" } };
    const { faults } = localSignals({ status: () => ({ at: minsAgo(5) }), state: { repos: {}, codexReview } as any, jobs: () => [], ciBlocked: () => ({}), now: NOW });
    expect(signalLines(sig({ faults }))).toEqual([
      "faults:",
      "  Codex reviews keep failing — `review.codexModel` may be retired; set a current model in the machine config",
    ]);
  });

  test("localSignals: a repo whose gh repo view keeps failing lists repo-lookup-failing under faults, with the gh commands", () => {
    const repoCache = { at: minsAgo(5), repos: [{ slug: "octo/app", localPath: "/grind/app", defaultBranch: "master", hasWorkflows: false, pushedAt: "", eligible: true, lookupFailedSince: minsAgo(70), lookupError: "HTTP 502" }] };
    const { faults } = localSignals({ status: () => ({ at: minsAgo(5) }), state: { repos: {}, repoCache } as any, jobs: () => [], ciBlocked: () => ({}), now: NOW });
    expect(signalLines(sig({ faults }))).toEqual([
      "faults:",
      "  GitHub lookups of octo/app keep failing — Run `gh auth status`, then `gh repo view octo/app` to see the error",
    ]);
    const excluded = localSignals({ status: () => ({ at: minsAgo(5) }), state: { repos: {}, repoCache } as any, jobs: () => [], ciBlocked: () => ({}), now: NOW, excluded: (r) => r === "octo/app" });
    expect(excluded.faults).toEqual([]);
  });

  test("localSignals: a repo whose launches keep failing on labels lists launch-failing under faults, unless it's excluded", () => {
    const jobs = [90, 60, 30].map((m) => ({ id: `j${m}`, repo: "octo/app", mode: "implement", issue: 7, status: "failed", createdAt: minsAgo(m), finishedAt: minsAgo(m), summary: "launch failed: label edit on octo/app#7 failed: HTTP 401: Bad credentials", launchFailed: true, labelStepFailed: "edit" }));
    const inp = { status: () => ({ at: minsAgo(5) }), state: { repos: {} } as any, jobs: () => jobs as any, ciBlocked: () => ({}), now: NOW };
    expect(signalLines(sig({ faults: localSignals(inp).faults }))).toEqual([
      "faults:",
      "  Launches in octo/app keep failing on GitHub labels — Run `gh auth status`, then `gh auth login` if its token is expired or revoked",
    ]);
    expect(localSignals({ ...inp, excluded: (r: string) => r === "octo/app" }).faults).toEqual([]);
  });

  test("localSignals: launches whose worker never starts list workers-not-starting under faults (#139)", () => {
    const jobs = [90, 60].map((m) => ({ id: `j${m}`, repo: "octo/app", mode: "implement", issue: 7, status: "stalled", createdAt: minsAgo(m), finishedAt: minsAgo(m - 15), summary: "its thread never started within 15 min" }));
    const { faults } = localSignals({ status: () => ({ at: minsAgo(5) }), state: { repos: {} } as any, jobs: () => jobs as any, ciBlocked: () => ({}), now: NOW });
    expect(signalLines(sig({ faults }))).toEqual([
      "faults:",
      "  The last 2 launches never started a worker in T3 — Open the newest \"Agent job\" thread in T3 to see why it didn't start; if its model is gone or there is no such thread, recreate the webhook with `t3/recreate-agent-job.md`",
    ]);
  });

  test("localSignals: upkeep that has failed for 3 hours lists upkeep-failing under faults, unless the repo is excluded", () => {
    const failure = { since: minsAgo(180), lastAt: minsAgo(5), count: 18, error: "umbrella read returned no data: HTTP 401: Bad credentials" };
    const inp = { status: () => ({ at: minsAgo(5) }), state: { repos: {}, upkeepFailures: { umbrella: { "octo/app": failure } } } as any, jobs: () => [], ciBlocked: () => ({}), now: NOW };
    expect(signalLines(sig({ faults: localSignals(inp).faults }))).toEqual([
      "faults:",
      "  The umbrella PR check for octo/app keeps failing — Run `gh auth status`, then `gh auth login` if its token is expired or revoked",
    ]);
    expect(localSignals({ ...inp, excluded: (r: string) => r === "octo/app" }).faults).toEqual([]);
  });

  test("localSignals: failing ticks list tick-failing under faults, not pump-not-ticking", () => {
    const tickFailure = { since: minsAgo(50), lastAt: minsAgo(5), count: 5, error: "gh: HTTP 401: Bad credentials" };
    const { faults } = localSignals({ status: () => ({ at: minsAgo(50) }), state: { repos: {}, tickFailure } as any, jobs: () => [], ciBlocked: () => ({}), now: NOW });
    expect(faults.map((f) => f.kind)).toEqual(["tick-failing"]);
    expect(signalLines(sig({ faults }))).toEqual([
      "faults:",
      "  The pump's ticks are failing — Run `gh auth status`, then `gh auth login` if its token is expired or revoked",
    ]);
  });

  test("localSignals: a digest that hasn't run for over 26h lists digest-overdue under faults (#145)", () => {
    const faults = (h: number) => localSignals({ status: () => ({ at: minsAgo(5) }), state: { repos: {}, digest: { lastAt: minsAgo(h * 60) } } as any, jobs: () => [], ciBlocked: () => ({}), now: NOW }).faults;
    expect(faults(26)).toEqual([]);
    const lines = signalLines(sig({ faults: faults(48) }));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toStartWith("  The daily digest hasn't run for 48h — Run the `Agent digest` schedule in T3 now");
  });
});
