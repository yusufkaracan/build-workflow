import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";
import { applyChanges, STATE_LOCK_STALE_MS } from "../src/store";

describe("applying a reader's changes onto a newer state", () => {
  const apply = (base: object, current: object, target: object) => {
    const t = structuredClone(target) as Record<string, unknown>;
    applyChanges(base as Record<string, unknown>, current as Record<string, unknown>, t);
    return t;
  };
  test("copies only the fields the reader changed, keeping everyone else's", () => {
    const base = { repos: { a: { lastPlannedAt: "1" }, b: { cooldownUntil: "x" } }, plansByDay: { d1: 1 }, quotaUnknownSince: "q" };
    const current = { repos: { a: { lastPlannedAt: "2" }, b: { cooldownUntil: "x" } }, plansByDay: { d1: 2 }, quotaUnknownSince: "q" };
    const target = { repos: { a: { lastPlannedAt: "1", lastPlanIssue: 9 }, b: {} }, plansByDay: { d1: 1 } };
    expect(apply(base, current, target)).toEqual({ repos: { a: { lastPlannedAt: "2", lastPlanIssue: 9 }, b: {} }, plansByDay: { d1: 2 } });
  });
  test("deletes what the reader deleted, adds what it added, and replaces arrays whole", () => {
    const base = { webhookError: { count: 1 }, stuckWorktrees: [{ path: "/a" }], repos: {} };
    const current = { stuckWorktrees: [{ path: "/b" }], repos: { n: { labelsVersion: 2 } }, decisionSeen: { "o/r#1": "t" } };
    const target = { webhookError: { count: 1 }, stuckWorktrees: [{ path: "/a" }, { path: "/c" }], repos: { m: {} } };
    expect(apply(base, current, target)).toEqual({ stuckWorktrees: [{ path: "/b" }], repos: { m: {}, n: { labelsVersion: 2 } }, decisionSeen: { "o/r#1": "t" } });
  });
  test("merges a record the reader added into one another writer added meanwhile under the same key", () => {
    const base = { repos: {} };
    const current = { repos: { a: { lastPlannedAt: "2", labelsVersion: 2 } } };
    const target = { repos: { a: { lastPlanIssue: 9 } } };
    expect(apply(base, current, target)).toEqual({ repos: { a: { lastPlanIssue: 9, lastPlannedAt: "2", labelsVersion: 2 } } });
  });
  test("still replaces a value that turned into a record, or a record that turned into something else", () => {
    expect(apply({ x: "s", y: { a: 1 } }, { x: { a: 1 }, y: [1] }, { x: "s", y: { a: 1, b: 2 } })).toEqual({ x: { a: 1 }, y: [1] });
  });
  test("writes a changed repo list or sync result whole, so its fields can't come from two writers", () => {
    const base = { repoCache: { at: "1", repos: [{ slug: "a", eligible: true }] }, repos: { a: { localSync: { status: "error", detail: "x", at: "1" } } } };
    // The reader's scan found the same list (only `at` changed) and a new error; another writer changed both meanwhile.
    const current = { repoCache: { at: "3", repos: [{ slug: "a", eligible: true }] }, repos: { a: { localSync: { status: "error", detail: "y", at: "3" } } } };
    const target = { repoCache: { at: "2", repos: [{ slug: "a", eligible: false }] }, repos: { a: { lastPlanIssue: 4, localSync: { status: "in-sync", detail: "ok", at: "2" } } } };
    expect(apply(base, current, target)).toEqual({ repoCache: current.repoCache, repos: { a: { lastPlanIssue: 4, localSync: current.repos.a.localSync } } });
  });
  test("keeps a repo list or sync result another writer saved with a later time", () => {
    const base = { repoCache: { at: "1", repos: [{ slug: "a", eligible: true }] }, repos: { a: { localSync: { status: "error", detail: "x", at: "1" } } } };
    const current = { repoCache: { at: "2", repos: [{ slug: "a", eligible: true }] }, repos: { a: { localSync: { status: "error", detail: "y", at: "2" } } } };
    const target = { repoCache: { at: "3", repos: [{ slug: "a", eligible: false }] }, repos: { a: { localSync: { status: "in-sync", detail: "ok", at: "3" } } } };
    expect(apply(base, current, target)).toEqual(target);
  });
  describe("a repo whose gh repo view failed in the kept scan", () => {
    // Times are "T<n>": a scan started at Tn views or fails at Tn.
    const repo = (over: object = {}) => ({ slug: "o/a", localPath: "/g/a", defaultBranch: "master", hasWorkflows: false, pushedAt: "", eligible: true, viewedAt: "T1", ...over });
    const failing = (since: string, err: string, over: object = {}) => repo({ lookupFailedSince: since, lookupError: err, ...over });
    const scan = (at: string, r: object) => ({ repoCache: { at, repos: [r] } });
    const base = scan("T1", repo());
    /** The state on disk once both scans are saved, in either order: the result must not depend on it. */
    const bothOrders = (a: ReturnType<typeof scan>, b: ReturnType<typeof scan>) => {
      const ab = apply(base, b, apply(base, a, base));
      const ba = apply(base, a, apply(base, b, base));
      expect(ab).toEqual(ba);
      return ab;
    };

    test("keeps the streak's earlier start that the other scan recorded, and the later scan's error", () => {
      expect(bothOrders(scan("T2", failing("T2", "e2")), scan("T3", failing("T3", "e3")))).toEqual(scan("T3", failing("T2", "e3")));
    });

    test("takes the freshest successful view over an entry kept from an older list, in either save order", () => {
      // T2's view found the repo archived; T3 started from the T1 list, its view failed, and it kept T1's eligible entry.
      const archived = repo({ eligible: false, reason: "archived", pushedAt: "P2", viewedAt: "T2" });
      expect(bothOrders(scan("T2", archived), scan("T3", failing("T3", "e3"))))
        .toEqual(scan("T3", failing("T3", "e3", { eligible: false, reason: "archived", pushedAt: "P2", viewedAt: "T2" })));
      // An entry that never reached the view (excluded meanwhile) isn't a view to take.
      const excluded = repo({ eligible: false, reason: "excluded in config", defaultBranch: "main", viewedAt: undefined });
      expect(apply(base, scan("T3", failing("T3", "e3")), scan("T2", excluded))).toEqual(scan("T3", failing("T3", "e3")));
    });

    test("doesn't join a failure from before a successful view to a streak after it", () => {
      // A inherited an 11:00-style streak (T0) and saves late; B viewed fine at T5; C failed at T6 from B's list.
      const a = scan("T4", failing("T0", "eA", { viewedAt: "T-1" }));
      const c = scan("T6", failing("T6", "eC", { viewedAt: "T5" }));
      expect(apply(base, a, c)).toEqual(c);
      // The same with B saved in between and A last.
      expect(apply(base, a, apply(base, c, scan("T5", repo({ viewedAt: "T5" }))))).toEqual(c);
    });

    test("counts a scan's own failure after the view even when the streak it carries predates it, in either order", () => {
      // B viewed fine at T5; A carried a T0 streak from an older list and failed at T6; C failed at T7 from B's list.
      const a = scan("T6", failing("T0", "eA", { viewedAt: "T-1" }));
      const c = scan("T7", failing("T7", "eC", { viewedAt: "T5" }));
      expect(bothOrders(a, c)).toEqual(scan("T7", failing("T6", "eC", { viewedAt: "T5" })));
    });

    test("leaves a scan without failures, and a cleared failure, as they are", () => {
      const ours = scan("T3", repo({ viewedAt: "T3" }));
      expect(apply(base, ours, scan("T2", failing("T2", "e2")))).toEqual(ours);
    });
  });
  test("changes nothing when the reader changed nothing", () => {
    const s = { repos: { a: { lastPlannedAt: "1" } }, plansByDay: {} };
    expect(apply(s, structuredClone(s), { repos: {}, plansByDay: { d: 3 } })).toEqual({ repos: {}, plansByDay: { d: 3 } });
  });
});

// The lock and finish() write state.json and job files, so they run in their own process on a scratch state folder.
describe("state.json updates", () => {
  let out: Record<string, any>;
  beforeAll(() => {
    const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "state-update.ts")], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "state-test-")) }, stdout: "pipe", stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    out = JSON.parse(p.stdout.toString());
  });

  test("an update is applied and written, leaving no lock or temp file", () => {
    expect(out.plain).toEqual({ returned: { lastPlanIssue: 3 }, onDisk: { lastPlanIssue: 3 }, leftovers: [] });
    expect(out.lockGone).toBe(true);
  });
  test("a stale lock is recovered at once", () => {
    expect(out.stale).toMatchObject({ onDisk: "2026-12-01T00:00:00.000Z", leftovers: [] });
    expect(out.stale.ms).toBeLessThan(1000);
  });
  test("a lock that is held is waited for", () => {
    expect(out.held).toMatchObject({ onDisk: { lastPlanIssue: 4 }, leftovers: [] });
    expect(out.held.ms).toBeGreaterThanOrEqual(200);
  });
  test("concurrent writers lose no update", () => {
    expect(out.concurrent).toEqual({ codes: [0, 0, 0, 0], counter: 100, leftovers: [] });
  });
  test("concurrent writers that all find a stale lock take it over one at a time, losing no update", () => {
    expect(out.concurrentStale).toEqual({ codes: [0, 0, 0, 0], counter: 100, leftovers: [] });
  });
  test("a writer whose lock was taken over writes nothing stale, leaves the new owner's lock, and retries", () => {
    expect(out.overran).toMatchObject({ calls: 2, theirs: { "o/r#1": "theirs" }, ours: "ours", leftovers: [] });
    expect(out.overran.waitedMs).toBeGreaterThanOrEqual(200); // it waited for the other's lock instead of removing it
  });
  test("a writer that refuses an unreadable state.json throws and leaves it as it was; a missing file is still created", () => {
    expect(out.refuseUnreadable).toEqual({
      threw: true, kept: true, arrayRefused: true, afterRefusal: [], created: { lastOkAt: "2026-12-05T00:00:00.000Z" },
      plain: { d: 1 }, leftovers: [],
    });
  });
  test("a finish between a tick's load and save keeps both the worker's and the tick's changes", () => {
    const s = out.midTick.state;
    expect(s.repos["o/p"].lastPlanIssue).toBe(7); // finish()
    expect(s.repos["o/p"].cooldownUntil).toBeString(); // finish(): blocked plan
    expect(s.webhookError).toMatchObject({ status: 404, message: "hook_not_found", count: 1 }); // the tick
    expect(Object.values(s.plansByDay)).toEqual([1]); // the tick
    expect(s.repos["o/c"]).toEqual({ labelsVersion: 1, lastPlannedAt: "2026-12-01T01:00:00.000Z" }); // the tick
    expect(s.quotaUnknownSince).toBeUndefined(); // cleared meanwhile; the tick's stale copy doesn't bring it back
    // A worker's review recorded meanwhile: the tick's stale copy (count 1) doesn't overwrite it.
    expect(s.codexReview).toEqual({ failure: { since: "2026-12-01T00:00:00.000Z", lastAt: "2026-12-01T02:00:00.000Z", count: 2, exit: 124, viaProxy: true, error: "second" } });
    expect(JSON.stringify(s)).not.toContain("secret-token");
    expect(out.midTick.leftovers).toEqual([]);
  });
});

// editState (the CLI commands' slow changes) writes state.json too, so it also runs in its own process.
describe("a CLI command's slow change to state.json", () => {
  let out: Record<string, any>;
  beforeAll(() => {
    const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "edit-state.ts")], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "edit-state-test-")) }, stdout: "pipe", stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    out = JSON.parse(p.stdout.toString());
  });

  test("keeps a locked write made while it ran, saves its own change, and returns what fn returned", () => {
    const s = out.concurrent.state;
    expect(s.repos["o/a"]).toEqual({ lastPlanIssue: 7, cooldownUntil: "2026-12-05T06:00:00.000Z" });
    expect(s.plansByDay).toEqual({ "2026-12-05": 1 });
    expect(s.repoCache).toEqual({ at: "2026-12-05T00:00:00.000Z", repos: [] });
    expect(out.concurrent.returned).toBe("fn's result");
  });
  test("holds no lock while fn runs: an updateState inside it doesn't wait for the stale takeover", () => {
    expect(out.concurrent.ms).toBeLessThan(STATE_LOCK_STALE_MS / 6);
  });
  test("merges per-repo fields into repo entries another writer changed or added meanwhile", () => {
    expect(out.perRepo).toEqual({
      "o/a": { lastPlanIssue: 1, cooldownUntil: "theirs", labelsVersion: 3 },
      "o/b": { lastPlanIssue: 2, localSync: { status: "ok", detail: "up to date", at: "2026-12-05T00:00:00.000Z" } },
    });
  });
  test("writes nothing when fn changes nothing", () => {
    expect(out.unchanged).toEqual({ same: true, mtimeKept: true });
  });
  test("saves nothing when fn throws", () => {
    expect(out.threw).toEqual({ threw: "gh failed", same: true });
  });
  test("loses none of another process's locked writes, where a plain load and save loses them", () => {
    expect(out.crossProcess).toEqual({ code: 0, counter: 40, repoCache: { at: "2026-12-05T00:00:00.000Z", repos: [] } });
    expect(out.crossProcessUnlocked.code).toBe(0);
    expect(out.crossProcessUnlocked.counter).toBe(0);
  });
});
