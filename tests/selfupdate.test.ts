import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { faultsFrom, pipelineFaults, SELF_UPDATE_HOLD_MINUTES } from "../src/faults";
import { renderChecks } from "../src/doctor";
import { failingOutsideChecks, OUTSIDE_CHECKS, outsideChecksIn } from "../src/outsidechecks";
import { outsideProbe } from "../src/pump";
import type { QuotaView } from "../src/quota";
import { recordWebhookFailure, type State } from "../src/store";
import { REPO_ROOT, type Config } from "../src/config";
import { faultLines } from "../src/digest";
import { HEAVY_LOCK_TIMEOUT } from "../src/helpers";
import { applyChanges } from "../src/store";
import { clearHold, describeSelfUpdate, detect, HEAVY_LOCK_EXIT, HEAVY_LOCK_MESSAGE, MAX_TRANSIENT_ATTEMPTS, probeFiles, realSelfUpdateIO, recordedHold, RETRY_BACKOFF_MS, selfUpdateTick, transientReason, type SelfUpdateIO, type SelfUpdateState } from "../src/selfupdate";
import { run, runOk, type Result } from "../src/sh";

const ok = (stdout = ""): Result => ({ code: 0, stdout, stderr: "" });
const err = (code: number, stderr = ""): Result => ({ code, stdout: "", stderr });

// Shas on origin's main, oldest first. A head outside this list has diverged.
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const X = "e".repeat(40);
const T0 = Date.parse("2026-12-03T10:00:00Z");

type World = {
  branch: string;
  head: string;
  origin: string;
  history: string[];
  dirty: boolean;
  lockChanged: boolean;
  fetchFails: boolean;
  mergeFails: boolean;
  resetFails: boolean;
  /** `git reset --keep` refuses on its own (an untracked file in the way). */
  keepRefused: boolean;
  /** Tracked files with uncommitted changes against HEAD. The update itself changes src/pump.ts (and bun.lock if lockChanged). */
  edits: string[];
  /** Tracked files staged against HEAD. */
  staged: string[];
  /** HEAD moves here once the verification starts: the owner committed in the live checkout meanwhile. */
  headDuringVerify?: string;
  /** The step (bun install, bun test, typecheck, doctor) that fails, if any. */
  failStep?: string;
  /** What the failing step returns. Default: exit 1, doctor with a ✗ the update could have caused. */
  failResult?: Result;
  /** How long each step takes on the fake clock. Default 5 s. */
  stepMs?: number;
  active: number;
  paused: boolean;
  mem: number;
  /** Doctor's outside checks failing right now, as the tick's probe reads them (not doctor's run inside the update). */
  outsideDown: string[];
  /** The update changes the files behind doctor's outside checks (OUTSIDE_PROBE_FILES), for every check. */
  checksChanged: boolean;
  /** state.json's `selfUpdate.released` on disk: written by a `--clear` after the tick loaded its copy. */
  releasedOnDisk?: string;
};

/** A fake live checkout: git commands against a linear history, and the verification steps as scripted. */
function fake(over: Partial<World> = {}) {
  const w: World = { branch: "main", head: A, origin: B, history: [A, B, C], dirty: false, lockChanged: false, fetchFails: false, mergeFails: false, resetFails: false, keepRefused: false, edits: [], staged: [], active: 0, paused: false, mem: 4000, outsideDown: [], checksChanged: false, ...over };
  const calls: string[] = [];
  const logs: string[] = [];
  const persisted: SelfUpdateState[] = [];
  /** For each read of `released` on disk: how many calls had been made by then. */
  const releasedReads: number[] = [];
  let clock = T0;
  const idx = (s: string) => w.history.indexOf(s);
  const git = async (args: string[]): Promise<Result> => {
    calls.push(`git ${args.join(" ")}`);
    const a = args.join(" ");
    if (a === "symbolic-ref --short -q HEAD") return w.branch ? ok(`${w.branch}\n`) : err(1);
    if (a === "fetch --quiet origin") return w.fetchFails ? err(128, "fatal: unable to access 'https://example.test/x.git/': timeout") : ok();
    if (a === "symbolic-ref --short -q refs/remotes/origin/HEAD") return ok("origin/main\n");
    if (a === "rev-parse --verify HEAD^{commit}") return ok(`${w.head}\n`);
    if (a === "rev-parse --verify refs/remotes/origin/main^{commit}") return ok(`${w.origin}\n`);
    if (a === "status --porcelain --untracked-files=no") return ok(w.dirty ? " M src/pump.ts\n" : "");
    if (args[0] === "merge-base") return idx(args[2]) >= 0 && idx(args[3]) >= 0 && idx(args[2]) <= idx(args[3]) ? ok() : err(1);
    if (args[0] === "merge") {
      if (w.mergeFails || !(idx(w.head) >= 0 && idx(w.head) <= idx(args[3]))) return err(128, "fatal: Not possible to fast-forward, aborting.");
      w.head = args[3];
      return ok();
    }
    if (args[0] === "diff" && args[1] === "--name-only") {
      const files = args.includes("--cached") ? w.staged : args.at(-1) === "HEAD" ? w.edits : ["src/pump.ts", ...(w.lockChanged ? ["bun.lock"] : [])];
      return ok(files.map((p) => `${p}\0`).join(""));
    }
    if (args[0] === "diff" && args.includes("src/outsidechecks.ts")) return w.checksChanged ? err(1) : ok();
    if (args[0] === "diff") return w.lockChanged ? err(1) : ok();
    if (args[0] === "reset") {
      if (args[1] !== "--keep") throw new Error(`unexpected git ${a}`);
      if (w.keepRefused) return err(128, "error: Untracked working tree file 'src/old.ts' would be overwritten by merge.\nfatal: Could not reset index file to revision 'aaaaaaa'.");
      if (w.resetFails) return err(128, "fatal: Unable to create '.git/index.lock': File exists.");
      w.head = args[3];
      return ok();
    }
    throw new Error(`unexpected git ${a}`);
  };
  const io: SelfUpdateIO = {
    git: (args) => git(args),
    exec: async (cmd, timeoutMs) => {
      const name = cmd.includes("install") ? "bun install" : cmd.includes("doctor") ? "doctor" : cmd.includes("typecheck") ? "typecheck" : "bun test";
      calls.push(`exec ${name} (${Math.round(timeoutMs / 1000)}s)`);
      if (w.headDuringVerify) w.head = w.headDuringVerify;
      clock += w.stepMs ?? 5_000;
      if (name !== w.failStep) return ok();
      return w.failResult ?? { code: 1, stdout: name === "doctor" ? "✓ gh on PATH\n✗ this machine's config — ~/.agent-workflow/config.json: bad JSON\n" : "1 fail\n", stderr: "" };
    },
    activeJobs: () => w.active,
    paused: () => w.paused,
    freeMemMb: () => w.mem,
    persist: (su) => persisted.push(structuredClone(su)),
    log: (m) => logs.push(m),
    now: () => clock,
    bun: "bun",
    outsideFailing: async (labels) => {
      calls.push(`probe ${labels.join(", ")}`);
      return labels.filter((l) => w.outsideDown.includes(l));
    },
    releasedOnDisk: () => {
      releasedReads.push(calls.length);
      return w.releasedOnDisk;
    },
  };
  return { w, io, calls, logs, persisted, releasedReads, advance: (ms: number) => (clock += ms) };
}

const ON = { selfUpdate: true, minFreeMemMb: 1000 };
const gitCalls = (calls: string[]) => calls.filter((c) => c.startsWith("git "));
const mutating = (calls: string[]) => calls.filter((c) => /^git (merge |reset|stash|checkout)/.test(c));
const faultsOf = (state: { selfUpdate?: SelfUpdateState }, now = T0) => pipelineFaults({ now, statusAt: new Date(now).toISOString(), jobs: [], selfUpdate: state.selfUpdate });

describe("self-update: when it does nothing", () => {
  test("off or missing: no git command runs, and a recorded hold is dropped", async () => {
    for (const cfg of [{ minFreeMemMb: 1000 }, { selfUpdate: false, minFreeMemMb: 1000 }]) {
      const f = fake();
      const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "2026-12-03T09:00:00Z" } };
      expect(await selfUpdateTick(cfg, state, f.io)).toEqual({ action: "off" });
      expect(f.calls).toEqual([]);
      expect(state.selfUpdate).toBeUndefined();
      expect(recordedHold(cfg, { target: B })).toBeNull();
      expect(describeSelfUpdate(cfg, { target: B }).status).toBe("ok");
    }
  });

  test("off, with an interrupted update or a failed rollback: only that part is kept, without the hold; no git; ⚠ and a fault", async () => {
    const at = "2026-12-03T09:00:00.000Z";
    const updating = { from: A, to: B, at };
    const broken = { target: B, from: A, step: "bun test", at, detail: "1 fail", rollbackError: "HEAD is at bbbbbbb and wasn't reset: uncommitted changes to src/pump.ts, which the update changed" };
    const cases: [SelfUpdateState, SelfUpdateState][] = [
      [{ target: B, since: at, updating, checkedAt: at, released: C }, { updating }],
      [{ target: B, since: at, failed: broken, last: { from: X, to: A, at } }, { failed: broken }],
      // A failure that isn't a failed rollback goes, like the rest; the interrupted update stays.
      [{ target: B, since: at, updating, failed: { target: C, from: A, step: "doctor", at, transient: true, reason: "timed out", attempts: 1, retryAt: at } }, { updating }],
    ];
    for (const [before, kept] of cases) {
      const f = fake();
      const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: structuredClone(before) };
      expect(await selfUpdateTick({ selfUpdate: false, minFreeMemMb: 1000 }, state, f.io)).toEqual({ action: "off" });
      expect(f.calls).toEqual([]);
      expect(state.selfUpdate).toEqual(kept);
      // A second tick keeps it as it is.
      expect(await selfUpdateTick({ selfUpdate: false, minFreeMemMb: 1000 }, state, f.io)).toEqual({ action: "off" });
      expect(state.selfUpdate).toEqual(kept);
      const OFF = { selfUpdate: false };
      expect(recordedHold(OFF, state.selfUpdate)).toBeNull();
      const d = describeSelfUpdate(OFF, state.selfUpdate, "/srv/live");
      expect(d.status).toBe("warn");
      expect(d.detail).toStartWith("off, but ");
      expect(d.detail).toContain("bbbbbbb");
      expect(d.detail).toEndWith("check /srv/live and run `agentctl self-update --clear`");
      const faults = faultsOf(state);
      expect(faults).toHaveLength(1);
      expect(faults[0]).toMatchObject({ kind: "self-update", since: at });
      expect(faults[0].title).toContain("turned off");
      expect(faults[0].detail).toContain("bbbbbbb");
      expect(faults[0].severity).toBeUndefined();
      expect(faultsFrom({ at: new Date(T0).toISOString() }, { selfUpdate: state.selfUpdate }, [], T0).map((x) => x.kind)).toEqual(["self-update"]);
    }
    expect(describeSelfUpdate({ selfUpdate: false }, { updating }, "/srv/live").detail).toContain("an update to bbbbbbb was interrupted");
    expect(describeSelfUpdate({ selfUpdate: false }, { failed: broken }, "/srv/live").detail).toContain("its rollback to aaaaaaa didn't complete");
  });

  test("off, with an interrupted update or a failed rollback kept: the live-checkout-behind fault doesn't double it up", () => {
    const at = "2026-12-03T09:00:00.000Z";
    const liveCheckout = { checkedAt: at, path: "/srv/live", branch: "main", defaultBranch: "main", head: A, target: B, behind: 1, dirty: false, behindSince: "2026-12-01T09:00:00.000Z" };
    const faults = pipelineFaults({ now: T0, statusAt: new Date(T0).toISOString(), jobs: [], selfUpdate: { updating: { from: A, to: B, at } }, liveCheckout });
    expect(faults.map((x) => x.kind)).toEqual(["self-update"]);
  });

  test("turned back on with a kept record: no rollback, launches held until --clear; status shows it before the next tick", async () => {
    const at = "2026-12-03T09:00:00.000Z";
    // An interrupted update kept while off: the owner may have fixed the checkout by hand at its commit.
    const f = fake({ head: B, origin: B });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { updating: { from: A, to: B, at } } };
    expect(describeSelfUpdate(ON, state.selfUpdate)).toMatchObject({ status: "warn", detail: expect.stringContaining("the next tick holds launches") });
    expect(recordedHold(ON, state.selfUpdate)).toContain("was interrupted");
    const r = await selfUpdateTick(ON, state, f.io);
    expect(r).toMatchObject({ action: "hold", decision: expect.stringContaining("rollback to aaaaaaa didn't complete") });
    expect(f.calls).toEqual([]);
    expect(f.w.head).toBe(B);
    expect(state.selfUpdate).toMatchObject({ target: B, failed: { target: B, from: A, step: "interrupted", rollbackError: expect.stringContaining("not rolled back") } });
    expect(state.selfUpdate?.updating).toBeUndefined();
    // It stays held, with no git, until the owner clears it; then the usual check runs.
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(f.calls).toEqual([]);
    expect(clearHold(state.selfUpdate)).toStartWith("released");
    expect(await selfUpdateTick(ON, state, f.io)).toEqual({ action: "none", note: "live checkout is up to date" });

    // A failed rollback kept while off: ✗ before the next tick, which holds again.
    const broken = { target: B, from: A, step: "bun test", at, rollbackError: "HEAD is at bbbbbbb and wasn't reset" };
    const g = fake({ head: B });
    const kept: { selfUpdate?: SelfUpdateState } = { selfUpdate: { failed: broken } };
    expect(describeSelfUpdate(ON, kept.selfUpdate).status).toBe("fail");
    expect(recordedHold(ON, kept.selfUpdate)).toContain("rollback to aaaaaaa didn't complete");
    expect(await selfUpdateTick(ON, kept, g.io)).toMatchObject({ action: "hold" });
    expect(g.calls).toEqual([]);
    expect(kept.selfUpdate).toMatchObject({ target: B, since: at });
  });

  test("turned back on, --clear before the next tick removes a kept record", () => {
    const at = "2026-12-03T09:00:00.000Z";
    const su: SelfUpdateState = { updating: { from: A, to: B, at }, checkedAt: at };
    expect(clearHold(su)).toStartWith("removed the record of the interrupted update to bbbbbbb");
    expect(su).toEqual({ checkedAt: at });
    const failed: SelfUpdateState = { failed: { target: B, from: A, step: "bun test", at, rollbackError: "x" } };
    expect(clearHold(failed)).toStartWith("removed the record of the failed rollback of the update to bbbbbbb");
    expect(failed).toEqual({});
  });

  test("--clear leaves a kept interrupted update alone while a tick may still be running it", () => {
    const at = "2026-12-03T09:00:00.000Z";
    for (const on of [false, true]) {
      const su: SelfUpdateState = { updating: { from: A, to: B, at } };
      expect(clearHold(su, on, Date.parse(at) + 10 * 60_000)).toStartWith("an update to bbbbbbb started at 2026-12-03 09:00 UTC may still be running; try again after 2026-12-03 09:20 UTC");
      expect(su).toEqual({ updating: { from: A, to: B, at } });
      expect(clearHold(su, on, Date.parse(at) + 20 * 60_000)).toStartWith("removed the record of the interrupted update to bbbbbbb");
    }
  });

  test("--clear with selfUpdate off removes a kept record, and says so", () => {
    const at = "2026-12-03T09:00:00.000Z";
    const su: SelfUpdateState = { updating: { from: A, to: B, at } };
    expect(clearHold(su, false)).toStartWith("removed the record of the interrupted update to bbbbbbb");
    expect(su).toEqual({});
    const failed: SelfUpdateState = { failed: { target: B, from: A, step: "bun test", at, rollbackError: "x" } };
    expect(clearHold(failed, false)).toStartWith("removed the record of the failed rollback of the update to bbbbbbb");
    expect(failed).toEqual({});
    expect(clearHold(undefined, false)).toStartWith("nothing to clear: selfUpdate is off");
    expect(clearHold({}, false)).toStartWith("nothing to clear: selfUpdate is off");
  });

  test("the owner's pause wins: no git, nothing changed", async () => {
    const f = fake({ paused: true });
    const state = { selfUpdate: { target: B, since: "2026-12-03T09:00:00Z" } };
    expect(await selfUpdateTick(ON, state, f.io)).toEqual({ action: "paused" });
    expect(f.calls).toEqual([]);
    expect(state.selfUpdate).toEqual({ target: B, since: "2026-12-03T09:00:00Z" });
  });

  test("up to date: nothing happens, and a manual pull ends a failed hold", async () => {
    const f = fake({ head: B });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "x", failed: { target: B, from: A, step: "bun test", at: "x" } } };
    expect(await selfUpdateTick(ON, state, f.io)).toEqual({ action: "none", note: "live checkout is up to date" });
    expect(mutating(f.calls)).toEqual([]);
    expect(state.selfUpdate).toEqual({ checkedAt: new Date(T0).toISOString() });
    expect(faultsOf(state)).toEqual([]);
    expect(describeSelfUpdate(ON, state.selfUpdate)).toMatchObject({ status: "ok", detail: "on; up to date as of 2026-12-03 10:00 UTC" });
  });

  test("ahead of origin (unpushed commits): nothing happens", async () => {
    const f = fake({ head: C, origin: B });
    const state = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none" });
    expect(mutating(f.calls)).toEqual([]);
  });

  test("off its default branch: no merge, no hold", async () => {
    const f = fake({ branch: "my-experiment" });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none" });
    expect(mutating(f.calls)).toEqual([]);
    expect(describeSelfUpdate(ON, state.selfUpdate)).toMatchObject({ status: "warn", detail: expect.stringContaining("on my-experiment, not main") });
  });
});

describe("self-update: behind origin", () => {
  test("with active jobs: launches are held, no merge, and the decision says why", async () => {
    const f = fake({ active: 2 });
    const state: { selfUpdate?: SelfUpdateState } = {};
    const r = await selfUpdateTick(ON, state, f.io);
    expect(r).toEqual({ action: "hold", decision: "holding launches to update to bbbbbbb (waiting for 2 active job(s) to finish)" });
    expect(mutating(f.calls)).toEqual([]);
    expect(state.selfUpdate).toMatchObject({ target: B, since: new Date(T0).toISOString() });
    expect(recordedHold(ON, state.selfUpdate)).toStartWith("holding launches to update to bbbbbbb");
    expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("warn");
    // Held, but not yet a fault: that takes SELF_UPDATE_HOLD_MINUTES.
    expect(faultsOf(state)).toEqual([]);
    const later = faultsOf(state, T0 + SELF_UPDATE_HOLD_MINUTES * 60_000);
    expect(later.map((x) => x.kind)).toEqual(["self-update"]);
    expect(later[0].detail).toContain("bbbbbbb");
  });

  test("with too little free memory: held, no merge", async () => {
    const f = fake({ mem: 500 });
    const r = await selfUpdateTick(ON, {}, f.io);
    expect(r).toMatchObject({ action: "hold", decision: expect.stringContaining("waiting for free memory") });
    expect(mutating(f.calls)).toEqual([]);
  });

  test("idle, clean, checks pass: fast-forward, verify, hold cleared, logged", async () => {
    const f = fake({ active: 1 });
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    f.w.active = 0;
    f.calls.length = 0;
    const r = await selfUpdateTick(ON, state, f.io);
    expect(r).toEqual({ action: "updated", from: A, to: B, decision: "self-updated aaaaaaa..bbbbbbb; the next tick runs the new code" });
    expect(f.w.head).toBe(B);
    expect(f.calls.filter((c) => !c.startsWith("git ") || /merge |diff|reset/.test(c))).toEqual([
      `git merge --ff-only --quiet ${B}`,
      `git diff --quiet ${A} ${B} -- bun.lock`,
      "exec bun test (300s)",
      "exec typecheck (240s)",
      "exec doctor (120s)",
    ]);
    // The hold and the update in progress were saved before the merge, so a killed tick leaves them behind.
    expect(f.persisted).toEqual([{ target: B, since: new Date(T0).toISOString(), checkedAt: new Date(T0).toISOString(), updating: { from: A, to: B, at: new Date(T0).toISOString() } }]);
    expect(state.selfUpdate).toEqual({ checkedAt: expect.any(String), last: { from: A, to: B, at: expect.any(String) } });
    expect(f.logs).toContain("self-updated aaaaaaa..bbbbbbb");
    expect(faultsOf(state)).toEqual([]);
  });

  test("a changed bun.lock is installed before the tests", async () => {
    const f = fake({ lockChanged: true });
    expect(await selfUpdateTick(ON, {}, f.io)).toMatchObject({ action: "updated" });
    expect(f.calls.filter((c) => c.startsWith("exec"))).toEqual(["exec bun install (240s)", "exec bun test (300s)", "exec typecheck (240s)", "exec doctor (120s)"]);
  });

  for (const step of ["bun test", "typecheck", "doctor"]) {
    test(`${step} fails: rolled back to the old sha, launches held, a fault everywhere, not retried`, async () => {
      const f = fake({ failStep: step });
      const state: { selfUpdate?: SelfUpdateState } = {};
      const r = await selfUpdateTick(ON, state, f.io);
      expect(r).toMatchObject({ action: "hold", decision: expect.stringContaining(`self-update to bbbbbbb failed at ${step}; rolled back to aaaaaaa`) });
      expect(f.w.head).toBe(A);
      expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`, `git reset --keep --quiet ${A}`]);
      expect(state.selfUpdate).toMatchObject({ target: B, failed: { target: B, from: A, step } });
      expect(state.selfUpdate?.updating).toBeUndefined();

      const faults = faultsOf(state);
      expect(faults.map((x) => x.kind)).toEqual(["self-update"]);
      expect(faults[0].detail).toStartWith(`self-update to bbbbbbb failed at ${step}; rolled back to aaaaaaa; launches held`);
      if (step === "doctor") expect(faults[0].detail).toContain("✗ this machine's config");
      // The digest and overview --json read it from state.json through faultsFrom.
      expect(faultsFrom({ at: new Date(T0).toISOString() }, state, [], T0).map((x) => x.kind)).toEqual(["self-update"]);
      expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("fail");

      // Next tick: the same sha isn't retried, and launches stay held.
      f.calls.length = 0;
      expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
      expect(mutating(f.calls)).toEqual([]);
      expect(f.calls.filter((c) => c.startsWith("exec"))).toEqual([]);

      // A newer sha on origin is tried.
      f.w.origin = C;
      f.w.failStep = undefined;
      expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "updated", from: A, to: C });
      expect(faultsOf(state)).toEqual([]);
    });
  }

  test("a failed install of a changed bun.lock re-installs the old one on rollback", async () => {
    const f = fake({ lockChanged: true, failStep: "bun install" });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(f.w.head).toBe(A);
    expect(f.calls.filter((c) => c.startsWith("exec"))).toEqual(["exec bun install (240s)", "exec bun install (240s)"]);
    expect(state.selfUpdate?.failed).toMatchObject({ step: "bun install", rollbackError: expect.stringContaining("bun install of the old bun.lock failed") });
  });

  test("--clear releases a failed hold: launches continue on the current code until a newer sha", async () => {
    const f = fake({ failStep: "bun test" });
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    expect(clearHold(state.selfUpdate)).toStartWith("released");
    expect(faultsOf(state)).toEqual([]);
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("released") });
    expect(state.selfUpdate?.target).toBeUndefined();
    expect(clearHold(state.selfUpdate)).toStartWith("nothing to clear");
    f.w.origin = C;
    f.w.failStep = undefined;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "updated", to: C });
  });

  test("tracked uncommitted changes: no merge, stash or reset; no hold; the fault names the skipped sha", async () => {
    const f = fake({ dirty: true });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: new Date(T0 - 60_000).toISOString() } };
    const r = await selfUpdateTick(ON, state, f.io);
    expect(r).toEqual({ action: "none", note: "live checkout has uncommitted changes; update to bbbbbbb skipped" });
    expect(mutating(f.calls)).toEqual([]);
    expect(state.selfUpdate?.target).toBeUndefined();
    const faults = faultsOf(state);
    expect(faults).toMatchObject([{ kind: "self-update", detail: "live checkout has uncommitted changes; update to bbbbbbb skipped" }]);
    expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("warn");
    // Cleaned up by the owner: the next tick updates.
    f.w.dirty = false;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "updated" });
    expect(faultsOf(state)).toEqual([]);
  });

  test("diverged history: no merge, no hold, and a fault", async () => {
    const f = fake({ head: X });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: "live checkout has diverged from origin/main; update to bbbbbbb skipped" });
    expect(mutating(f.calls)).toEqual([]);
    expect(faultsOf(state)).toMatchObject([{ kind: "self-update", detail: expect.stringContaining("diverged") }]);
  });

  test("a failed fetch is reported, and the check goes on against the last fetched origin", async () => {
    const f = fake({ fetchFails: true, active: 1 });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(state.selfUpdate?.fetchError?.message).toContain("<url>");
    expect(JSON.stringify(state)).not.toContain("example.test");
  });

  test("a release written to disk after the tick loaded the state wins: no fast-forward, and the save keeps it without the old target", async () => {
    // The tick loaded a hold for B; the owner's --clear then released B on disk, before the update started.
    const loaded: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "2026-12-03T09:00:00.000Z", checkedAt: "2026-12-03T09:00:00.000Z" } };
    const base = structuredClone(loaded);
    const onDisk: Record<string, unknown> = { selfUpdate: { released: B, checkedAt: "2026-12-03T09:00:00.000Z" } };
    const f = fake({ releasedOnDisk: B });
    const r = await selfUpdateTick(ON, loaded, f.io);
    expect(r).toEqual({ action: "none", note: "update to bbbbbbb released by the owner; running the current code" });
    expect(mutating(f.calls)).toEqual([]);
    expect(f.calls.filter((c) => c.startsWith("exec"))).toEqual([]);
    expect(f.persisted).toEqual([]);
    expect(loaded.selfUpdate).toMatchObject({ released: B });
    expect(loaded.selfUpdate?.target).toBeUndefined();
    // The tick's end-of-tick save (commitState) writes only what it changed over what --clear wrote.
    applyChanges(base, loaded, onDisk);
    expect(onDisk.selfUpdate).toMatchObject({ released: B });
    expect((onDisk.selfUpdate as SelfUpdateState).target).toBeUndefined();
    expect((onDisk.selfUpdate as SelfUpdateState).since).toBeUndefined();
    expect(recordedHold(ON, onDisk.selfUpdate as SelfUpdateState)).toBeNull();

    // A release of another sha doesn't stop the update; it's read just before the update starts.
    const g = fake({ releasedOnDisk: A });
    expect(await selfUpdateTick(ON, {}, g.io)).toMatchObject({ action: "updated", to: B });
    expect(g.releasedReads).toEqual([g.calls.findIndex((c) => c.startsWith("git merge "))]);
  });

  test("an update cut off mid-way (the tick was killed) is rolled back and held on the next tick", async () => {
    const f = fake({ head: B });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "2026-12-03T09:00:00.000Z", updating: { from: A, to: B, at: "2026-12-03T09:00:00.000Z" } } };
    const r = await selfUpdateTick(ON, state, f.io);
    expect(r).toMatchObject({ action: "hold", decision: expect.stringContaining("failed at interrupted; rolled back to aaaaaaa") });
    expect(f.w.head).toBe(A);
    expect(state.selfUpdate).toMatchObject({ target: B, failed: { step: "interrupted", target: B, from: A } });
    expect(state.selfUpdate?.updating).toBeUndefined();
  });

  test("a failed rollback keeps launches held, even though HEAD now matches origin, until --clear", async () => {
    const f = fake({ failStep: "bun test", resetFails: true });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(f.w.head).toBe(B); // the rejected code is still checked out
    expect(state.selfUpdate?.failed?.rollbackError).toContain("index.lock");
    // Next ticks: "up to date" by ancestry, but nothing about this checkout was verified. Still held, nothing run.
    for (const origin of [B, C]) {
      f.w.origin = origin;
      f.calls.length = 0;
      expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("failed at bun test") });
      expect(f.calls).toEqual([]);
    }
    const faults = faultsOf(state);
    expect(faults).toMatchObject([{ kind: "self-update", detail: expect.stringContaining("rollback FAILED") }]);
    expect(faults[0].action).toContain("by hand");
    expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("fail");
    // The owner looked and released it: the next tick checks the checkout as usual.
    expect(clearHold(state.selfUpdate)).toContain("The rollback had failed");
    expect(faultsOf(state)).toEqual([]);
    f.w.origin = B;
    expect(await selfUpdateTick(ON, state, f.io)).toEqual({ action: "none", note: "live checkout is up to date" });
  });

  test("an interrupted update never resets a HEAD that isn't the update's own commit", async () => {
    const f = fake({ head: C, origin: C });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "2026-12-03T09:00:00.000Z", updating: { from: A, to: B, at: "2026-12-03T09:00:00.000Z" } } };
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(mutating(f.calls)).toEqual([]);
    expect(f.w.head).toBe(C);
    expect(state.selfUpdate?.failed?.rollbackError).toBe("HEAD is at ccccccc on main, neither aaaaaaa nor bbbbbbb, so it wasn't reset");
    // Held until the owner clears it, like any failed rollback.
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
  });

  test("an update interrupted after its reset still restores the old bun.lock's packages", async () => {
    const f = fake({ head: A, lockChanged: true });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "2026-12-03T09:00:00.000Z", updating: { from: A, to: B, at: "2026-12-03T09:00:00.000Z" } } };
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("rolled back to aaaaaaa") });
    expect(mutating(f.calls)).toEqual([]);
    expect(f.calls.filter((c) => c.startsWith("exec"))).toEqual(["exec bun install (240s)"]);
    expect(state.selfUpdate?.failed?.rollbackError).toBeUndefined();
  });

  test("a merge that can't fast-forward counts as a failure and is rolled back", async () => {
    const f = fake({ mergeFails: true });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(state.selfUpdate?.failed).toMatchObject({ step: "merge" });
    expect(f.w.head).toBe(A);
    // HEAD never moved, so there was nothing to reset.
    expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`]);
    expect(state.selfUpdate?.failed?.rollbackError).toBeUndefined();
  });

  test("a commit made during the verify window is never reset: held with a rollbackError until --clear", async () => {
    const f = fake({ failStep: "bun test", headDuringVerify: X });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("rollback to aaaaaaa didn't complete") });
    expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`]);
    expect(f.w.head).toBe(X);
    expect(state.selfUpdate?.failed?.rollbackError).toBe("HEAD is at eeeeeee on main, neither aaaaaaa nor bbbbbbb, so it wasn't reset");
    expect(f.logs.find((l) => l.startsWith("self-update to bbbbbbb failed"))).toContain("so it wasn't reset");
    expect(f.logs.join("\n")).not.toContain("rolled back to");
    expect(describeSelfUpdate(ON, state.selfUpdate)).toMatchObject({ status: "fail", detail: expect.stringContaining("ROLLBACK FAILED: HEAD is at eeeeeee") });
  });

  test("a refused reset --keep is held with a rollbackError, not forced", async () => {
    const f = fake({ failStep: "doctor", keepRefused: true });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`, `git reset --keep --quiet ${A}`]);
    expect(f.w.head).toBe(B);
    expect(state.selfUpdate?.failed?.rollbackError).toStartWith("HEAD is at bbbbbbb and wasn't reset: git reset --keep aaaaaaa refused");
    expect(state.selfUpdate?.failed?.rollbackError).toContain("would be overwritten");
    expect(f.logs.find((l) => l.startsWith("self-update to bbbbbbb failed"))).toContain("wasn't reset");
    expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("fail");
    expect(faultsOf(state)).toMatchObject([{ kind: "self-update", detail: expect.stringContaining("rollback FAILED") }]);
    // Held on later ticks too, with nothing run, until the owner has looked.
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(f.calls).toEqual([]);
  });

  test("an uncommitted change to a file the update changed (edit or deletion) is never reset over", async () => {
    const f = fake({ failStep: "bun test", headDuringVerify: B });
    f.io.exec = ((exec) => async (cmd: string[], ms: number) => {
      f.w.edits = ["src/pump.ts"];
      return exec(cmd, ms);
    })(f.io.exec);
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("held until you've checked the checkout") });
    expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`]);
    expect(f.w.head).toBe(B);
    expect(state.selfUpdate?.failed?.rollbackError).toBe("HEAD is at bbbbbbb and wasn't reset: uncommitted changes to src/pump.ts, which the update changed");
    expect(state.selfUpdate?.failed?.rollbackError).not.toContain("tried automatically");
  });

  test("an edit to a file the update didn't change doesn't stop the rollback", async () => {
    const f = fake({ failStep: "typecheck", edits: ["README.md"] });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("rolled back to aaaaaaa (a newer commit on origin is tried automatically") });
    expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`, `git reset --keep --quiet ${A}`]);
    expect(f.w.head).toBe(A);
    expect(state.selfUpdate?.failed?.rollbackError).toBeUndefined();
  });

  test("anything staged holds the rollback, since reset --keep would replace the index", async () => {
    const f = fake({ failStep: "doctor", staged: ["README.md"], edits: ["README.md"] });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`]);
    expect(f.w.head).toBe(B);
    expect(state.selfUpdate?.failed?.rollbackError).toBe("HEAD is at bbbbbbb and wasn't reset: staged changes to README.md");
  });

  test("an interrupted update held at the old sha still restores the old bun.lock's packages", async () => {
    const f = fake({ head: A, lockChanged: true, edits: ["src/pump.ts"] });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "2026-12-03T09:00:00.000Z", updating: { from: A, to: B, at: "2026-12-03T09:00:00.000Z" } } };
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(mutating(f.calls)).toEqual([]);
    expect(f.calls.filter((c) => c.startsWith("exec"))).toEqual(["exec bun install (240s)"]);
    expect(state.selfUpdate?.failed?.rollbackError).toBe("HEAD is at aaaaaaa and wasn't reset: uncommitted changes to src/pump.ts, which the update changed");
    // bun.lock itself edited: it may be the new one, so nothing is installed from it.
    const g = fake({ head: A, lockChanged: true, edits: ["bun.lock"] });
    const s2: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "2026-12-03T09:00:00.000Z", updating: { from: A, to: B, at: "2026-12-03T09:00:00.000Z" } } };
    expect(await selfUpdateTick(ON, s2, g.io)).toMatchObject({ action: "hold" });
    expect(g.calls.filter((c) => c.startsWith("exec"))).toEqual([]);
  });

  test("a merge that stopped part-way (HEAD still old, the update's files in the tree) is held, not reported rolled back", async () => {
    const f = fake({ mergeFails: true, edits: ["src/pump.ts"] });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`]);
    expect(state.selfUpdate?.failed).toMatchObject({ step: "merge", rollbackError: "HEAD is at aaaaaaa and wasn't reset: uncommitted changes to src/pump.ts, which the update changed" });
    expect(f.logs.join("\n")).not.toContain("rolled back to");
    expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("fail");
  });

  test("an interrupted update is rolled back with reset --keep, and a refusal holds instead", async () => {
    const f = fake({ head: B, keepRefused: true });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "2026-12-03T09:00:00.000Z", updating: { from: A, to: B, at: "2026-12-03T09:00:00.000Z" } } };
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(mutating(f.calls)).toEqual([`git reset --keep --quiet ${A}`]);
    expect(f.w.head).toBe(B);
    expect(state.selfUpdate?.failed).toMatchObject({ step: "interrupted", rollbackError: expect.stringContaining("wasn't reset") });
  });

  test("no code path runs git reset --hard", async () => {
    const src = await Bun.file(join(import.meta.dir, "..", "src", "selfupdate.ts")).text();
    expect(src).not.toMatch(/"--hard"/);
  });
});

describe("transientReason: which failed steps are retried", () => {
  const doctorOut = (...crossed: string[]): Result => ({ code: 1, stdout: renderChecks([{ status: "ok", label: "gh on PATH" }, ...crossed.map((label) => ({ status: "fail" as const, label, detail: "down" })), { status: "warn", label: "not paused", detail: "x" }]), stderr: "" });

  test("doctor failing only on checks the update can't cause", () => {
    expect(transientReason("doctor", doctorOut(OUTSIDE_CHECKS.quota))).toBe("quota dashboard reachable");
    expect(transientReason("doctor", doctorOut(OUTSIDE_CHECKS.gh, OUTSIDE_CHECKS.timer))).toBe("gh is authenticated, agent-pump.timer active");
    expect(transientReason("doctor", doctorOut(OUTSIDE_CHECKS.webhook))).toBe("webhook accepting launches");
    // Without a detail, renderChecks prints the bare label.
    expect(transientReason("doctor", { code: 1, stdout: "✗ gh is authenticated\n", stderr: "" })).toBe("gh is authenticated");
  });

  test("doctor failing on any other check, or with no ✗ line, is a real failure", () => {
    expect(transientReason("doctor", doctorOut("this machine's config"))).toBeNull();
    expect(transientReason("doctor", doctorOut(OUTSIDE_CHECKS.quota, "repos folder exists"))).toBeNull();
    expect(transientReason("doctor", { code: 1, stdout: "", stderr: "TypeError: x is not a function" })).toBeNull();
    // A label that only starts like an outside one isn't one.
    expect(transientReason("doctor", { code: 1, stdout: "✗ gh is authenticated for real\n", stderr: "" })).toBeNull();
  });

  test("a busy heavy lock, a timeout or the update's time budget, at any verification step", async () => {
    expect(HEAVY_LOCK_EXIT).toBe(HEAVY_LOCK_TIMEOUT);
    // heavy prints the message the classifier looks for.
    expect(await Bun.file(join(import.meta.dir, "..", "src", "helpers.ts")).text()).toContain(`\`${HEAVY_LOCK_MESSAGE} `);
    for (const step of ["bun install", "bun test", "typecheck", "doctor"]) {
      expect(transientReason(step, err(75, `${HEAVY_LOCK_MESSAGE} 900 s for the heavy lock /x: held`))).toBe("the heavy lock stayed busy");
      // A command heavy started that exits 75 itself is a real failure.
      expect(transientReason(step, err(75, "1 fail"))).toBeNull();
      expect(transientReason(step, err(124))).toBe("timed out");
      expect(transientReason(step, "out of time")).toBe("out of time for the update");
    }
  });

  test("a test or typecheck exit 1, an install failure, a merge and an interrupted update are real", () => {
    for (const step of ["bun test", "typecheck", "bun install"]) expect(transientReason(step, err(1, "1 fail"))).toBeNull();
    for (const step of ["merge", "interrupted"]) {
      expect(transientReason(step, err(124))).toBeNull();
      expect(transientReason(step, "out of time")).toBeNull();
    }
  });
});

describe("self-update: a failure for an outside reason is retried", () => {
  const MIN = 60_000;
  const quotaDown: Result = { code: 1, stdout: "✓ gh on PATH\n✗ quota dashboard reachable — unknown: down\n⚠ not paused\n", stderr: "" };

  test("doctor failing only on the quota dashboard: rolled back, launches go on, retried after the backoff", async () => {
    const f = fake({ failStep: "doctor", failResult: quotaDown });
    const state: { selfUpdate?: SelfUpdateState } = {};
    const r = await selfUpdateTick(ON, state, f.io);
    expect(r).toEqual({ action: "none", note: expect.stringContaining("self-update to bbbbbbb failed at doctor (quota dashboard reachable); retrying at ") });
    expect(r.action === "none" && r.note).toContain("attempt 2 of 3; launches continue on aaaaaaa");
    expect(f.w.head).toBe(A);
    expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`, `git reset --keep --quiet ${A}`]);
    const failedAt = f.io.now();
    expect(state.selfUpdate).toMatchObject({ failed: { target: B, from: A, step: "doctor", transient: true, reason: "quota dashboard reachable", attempts: 1, retryAt: new Date(failedAt + RETRY_BACKOFF_MS[0]).toISOString() } });
    expect(state.selfUpdate?.target).toBeUndefined();
    expect(state.selfUpdate?.since).toBeUndefined();
    // Saved at once, so a tick killed before its own save doesn't turn the retry into an interrupted update.
    expect(f.persisted.at(-1)).toEqual(state.selfUpdate);
    expect(recordedHold(ON, state.selfUpdate)).toBeNull();
    expect(f.logs.some((l) => l.includes("for an outside reason (quota dashboard reachable)") && l.includes("launches continue"))).toBe(true);

    // Before the retry is due: no merge, no step, no hold.
    f.advance(29 * MIN);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("retrying at") });
    expect(mutating(f.calls)).toEqual([]);
    expect(f.calls.filter((c) => c.startsWith("exec"))).toEqual([]);

    // Once it's due, the usual path takes over: it waits for idle like any update...
    f.advance(2 * MIN);
    f.w.active = 1;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("waiting for 1 active job(s)") });
    expect(recordedHold(ON, state.selfUpdate)).toStartWith("holding launches to update to bbbbbbb");
    const waiting = describeSelfUpdate(ON, state.selfUpdate);
    expect(waiting.status).toBe("warn");
    expect(waiting.detail).toContain("(waiting for active jobs to finish, attempt 2 of 3 after a failure for an outside reason)");
    // Launches are held now, like for any update waiting for idle: the hold fault's usual 3 h rule applies, not the
    // "launches continue" warning.
    expect(faultsOf(state, f.io.now())).toEqual([]);
    // ...then updates, and the dashboard is back.
    f.w.active = 0;
    f.w.failStep = undefined;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "updated", from: A, to: B });
    expect(state.selfUpdate?.failed).toBeUndefined();
    expect(faultsOf(state)).toEqual([]);
  });

  test("a pending retry is a warning everywhere, not a hold; healthy output is unchanged", async () => {
    const f = fake({ failStep: "doctor", failResult: { code: 1, stdout: "✗ gh is authenticated\n", stderr: "" } });
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    const retryAt = state.selfUpdate!.failed!.retryAt!;
    const hhmm = `${retryAt.slice(0, 16).replace("T", " ")} UTC`;
    const want = `self-update to bbbbbbb failed at doctor (gh is authenticated); retrying at ${hhmm} once gh is authenticated passes again, attempt 2 of 3; launches continue on aaaaaaa`;
    expect(describeSelfUpdate(ON, state.selfUpdate)).toEqual({ status: "warn", detail: want });
    const faults = faultsOf(state);
    expect(faults).toMatchObject([{ kind: "self-update", severity: "warn", detail: expect.stringContaining(want) }]);
    expect(faults[0].title).not.toContain("held");
    expect(faultsFrom({ at: new Date(T0).toISOString() }, state, [], T0)).toMatchObject([{ kind: "self-update", severity: "warn" }]);
    expect(faultLines(faults)[0]).toStartWith("- ⚠️ **Pipeline: ");
    // A failure that holds, and a healthy state, look as they did.
    const held = fake({ failStep: "bun test" });
    const heldState: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, heldState, held.io);
    expect(faultsOf(heldState)[0].severity).toBeUndefined();
    expect(faultLines(faultsOf(heldState))[0]).toStartWith("- 🛠 **Pipeline: ");
    expect(describeSelfUpdate(ON, heldState.selfUpdate).status).toBe("fail");
  });

  for (const [what, over] of [
    ["the heavy lock gave up (exit 75)", { failStep: "bun test", failResult: err(HEAVY_LOCK_EXIT, "agentctl heavy: gave up waiting 900 s for the heavy lock /x/heavy.lock: another heavy command still holds it") }],
    ["a step timed out (exit 124)", { failStep: "typecheck", failResult: err(124) }],
    ["the update ran out of its time budget", { stepMs: 6 * 60_000 }],
  ] as const) {
    test(`${what}: retried, launches not held`, async () => {
      const f = fake(over);
      const state: { selfUpdate?: SelfUpdateState } = {};
      expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none" });
      expect(f.w.head).toBe(A);
      expect(state.selfUpdate?.failed).toMatchObject({ transient: true, attempts: 1 });
      expect(state.selfUpdate?.target).toBeUndefined();
    });
  }

  test("the 3rd failure for an outside reason holds like any failure, and says it failed 3 times", async () => {
    const f = fake({ failStep: "doctor", failResult: quotaDown });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none" });
    f.advance(RETRY_BACKOFF_MS[0]);
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("attempt 3 of 3") });
    expect(state.selfUpdate?.failed).toMatchObject({ transient: true, attempts: 2, retryAt: new Date(f.io.now() + RETRY_BACKOFF_MS[1]).toISOString() });
    // Not due yet after the 1st backoff: the 2nd one is longer.
    f.advance(RETRY_BACKOFF_MS[0]);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none" });
    expect(mutating(f.calls)).toEqual([]);
    f.advance(RETRY_BACKOFF_MS[1]);
    const r = await selfUpdateTick(ON, state, f.io);
    expect(r).toMatchObject({ action: "hold", decision: expect.stringContaining(`failed at doctor (${MAX_TRANSIENT_ATTEMPTS} times in a row: quota dashboard reachable); rolled back to aaaaaaa`) });
    expect(state.selfUpdate).toMatchObject({ target: B, failed: { target: B, attempts: 3 } });
    expect(state.selfUpdate?.failed?.detail).toStartWith("failed 3 times in a row for an outside reason (quota dashboard reachable); the last: exit 1: ✗ quota dashboard reachable");
    expect(state.selfUpdate?.failed?.transient).toBeUndefined();
    expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("fail");
    expect(faultsOf(state)).toMatchObject([{ kind: "self-update", title: expect.stringContaining("launches are held"), detail: expect.stringContaining("failed 3 times") }]);
    // Held while the quota dashboard still fails, however long: no 4th try. (Once it passes again, it's tried once
    // more: see the #105 tests below.)
    f.w.outsideDown = [OUTSIDE_CHECKS.quota];
    f.advance(24 * 60 * MIN);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(mutating(f.calls)).toEqual([]);
  });

  test("a real failure on a retry holds at once", async () => {
    const f = fake({ failStep: "doctor", failResult: quotaDown });
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    f.advance(RETRY_BACKOFF_MS[0]);
    f.w.failStep = "bun test";
    f.w.failResult = undefined;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("failed at bun test; rolled back") });
    expect(state.selfUpdate?.failed).toEqual({ target: B, from: A, step: "bun test", at: expect.any(String), detail: "exit 1: 1 fail" });
  });

  test("a failure for an outside reason whose rollback errored holds until --clear", async () => {
    const f = fake({ failStep: "doctor", failResult: quotaDown, resetFails: true });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("rollback to aaaaaaa didn't complete") });
    expect(state.selfUpdate?.failed).toMatchObject({ step: "doctor", rollbackError: expect.stringContaining("index.lock") });
    expect(state.selfUpdate?.failed?.transient).toBeUndefined();
    f.advance(24 * 60 * MIN);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(f.calls).toEqual([]);
    expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("fail");
  });

  test("a newer commit, a manual pull or --clear drops a pending retry", async () => {
    const pending = async () => {
      const f = fake({ failStep: "doctor", failResult: quotaDown });
      const state: { selfUpdate?: SelfUpdateState } = {};
      await selfUpdateTick(ON, state, f.io);
      expect(state.selfUpdate?.failed?.transient).toBe(true);
      f.w.failStep = undefined;
      return { f, state };
    };
    // A newer commit is tried at once, backoff or not.
    let { f, state } = await pending();
    f.w.origin = C;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "updated", to: C });
    expect(state.selfUpdate?.failed).toBeUndefined();
    // A manual pull.
    ({ f, state } = await pending());
    f.w.head = B;
    expect(await selfUpdateTick(ON, state, f.io)).toEqual({ action: "none", note: "live checkout is up to date" });
    expect(state.selfUpdate?.failed).toBeUndefined();
    // --clear: that sha isn't retried, a newer one is installed.
    ({ f, state } = await pending());
    expect(clearHold(state.selfUpdate)).toStartWith("released: bbbbbbb won't be retried");
    expect(state.selfUpdate?.failed).toBeUndefined();
    expect(faultsOf(state)).toEqual([]);
    f.advance(RETRY_BACKOFF_MS[0]);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("released by the owner") });
    expect(mutating(f.calls)).toEqual([]);
    f.w.origin = C;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "updated", to: C });
  });

  test("a retry record that can't be saved holds launches for that tick", async () => {
    const f = fake({ failStep: "doctor", failResult: quotaDown });
    let saves = 0;
    f.io.persist = () => {
      if (++saves > 1) throw new Error("state.json: EACCES");
    };
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toEqual({ action: "hold", decision: expect.stringContaining("retry record couldn't be saved (state.json: EACCES)") });
    expect(f.w.head).toBe(A);
    // The tick's own save may still work: then the next tick sees the retry, and launches go on.
    f.io.persist = () => {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("retrying at") });
  });

  test("a due retry that meets uncommitted changes shows the dirty-checkout fault and its fix", async () => {
    const f = fake({ failStep: "doctor", failResult: quotaDown });
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    f.advance(RETRY_BACKOFF_MS[0]);
    f.w.dirty = true;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("uncommitted changes") });
    const faults = faultsOf(state);
    expect(faults.map((x) => x.action)).toEqual([expect.stringContaining("Commit or discard")]);
    expect(faults[0].severity).toBeUndefined();
    expect(describeSelfUpdate(ON, state.selfUpdate).detail).toContain("uncommitted changes");
    // Cleaned up: the retry goes ahead, and its attempt count carried over.
    f.w.dirty = false;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("attempt 3 of 3") });
  });

  test("--clear while a due retry waits for jobs drops the retry too", async () => {
    const f = fake({ failStep: "doctor", failResult: quotaDown });
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    f.advance(RETRY_BACKOFF_MS[0]);
    f.w.active = 1;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(clearHold(state.selfUpdate)).toStartWith("released");
    expect(state.selfUpdate?.failed).toBeUndefined();
    expect(describeSelfUpdate(ON, state.selfUpdate).detail).toContain("released with --clear");
  });

  test("a record from before this change (no transient field) still holds", async () => {
    const f = fake();
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: "x", failed: { target: B, from: A, step: "doctor", at: "x", detail: "exit 1: ✗ quota dashboard reachable" } } };
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(mutating(f.calls)).toEqual([]);
  });
});

describe("self-update: an outside check that still fails doesn't spend retries (#105)", () => {
  const MIN = 60_000;
  const QUOTA = OUTSIDE_CHECKS.quota;
  const quotaDown: Result = { code: 1, stdout: "✓ gh on PATH\n✗ quota dashboard reachable — unknown: down\n⚠ not paused\n", stderr: "" };
  const execs = (calls: string[]) => calls.filter((c) => c.startsWith("exec"));
  /** The quota feed is down: the tick's probe and the update's own doctor both see it. */
  const outage = () => fake({ failStep: "doctor", failResult: quotaDown, outsideDown: [QUOTA] });
  const recover = (f: ReturnType<typeof fake>) => {
    f.w.outsideDown = [];
    f.w.failStep = undefined;
    f.w.failResult = undefined;
  };

  test("the incident: quota unknown across 3 due retries, then back. Launches never held; updated once it's back", async () => {
    const f = outage();
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none" });
    expect(state.selfUpdate?.failed).toMatchObject({ transient: true, attempts: 1, reason: QUOTA });
    for (let i = 0; i < 3; i++) {
      f.advance(Date.parse(state.selfUpdate!.failed!.retryAt!) - f.io.now());
      f.calls.length = 0;
      const r = await selfUpdateTick(ON, state, f.io);
      expect(r).toEqual({ action: "none", note: expect.stringContaining(`(put off: ${QUOTA} still failing)`) });
      // No merge, no verification step, no attempt spent; the retry moves on by the current backoff step.
      expect(mutating(f.calls)).toEqual([]);
      expect(execs(f.calls)).toEqual([]);
      expect(f.calls).toContain(`probe ${QUOTA}`);
      expect(state.selfUpdate?.failed).toMatchObject({ transient: true, attempts: 1, retryAt: new Date(f.io.now() + RETRY_BACKOFF_MS[0]).toISOString() });
      expect(state.selfUpdate?.target).toBeUndefined();
      expect(recordedHold(ON, state.selfUpdate)).toBeNull();
      const d = describeSelfUpdate(ON, state.selfUpdate);
      expect(d).toEqual({ status: "warn", detail: expect.stringContaining(`once ${QUOTA} passes again, attempt 2 of 3; launches continue on aaaaaaa`) });
      expect(faultsOf(state, f.io.now())).toMatchObject([{ kind: "self-update", severity: "warn", detail: expect.stringContaining(`once ${QUOTA} passes again`) }]);
    }
    expect(f.logs.filter((l) => l.includes("put off") && l.includes("attempt 2 of 3 not spent"))).toHaveLength(3);
    // The feed is back: the next due retry runs, and the update goes in.
    recover(f);
    f.advance(Date.parse(state.selfUpdate!.failed!.retryAt!) - f.io.now());
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "updated", from: A, to: B });
    expect(state.selfUpdate?.failed).toBeUndefined();
  });

  test("a due retry whose check passes again runs and counts as before", async () => {
    const f = outage();
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    // The probe says the feed is back, but the update's own doctor still trips on it (flaky): the attempt is spent.
    f.w.outsideDown = [];
    f.advance(RETRY_BACKOFF_MS[0]);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("attempt 3 of 3") });
    expect(mutating(f.calls)).toEqual([`git merge --ff-only --quiet ${B}`, `git reset --keep --quiet ${A}`]);
    expect(state.selfUpdate?.failed).toMatchObject({ attempts: 2 });
  });

  test("a deferred retry put off at the 2nd backoff step waits 2 h, not 30 min", async () => {
    const f = outage();
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    f.w.outsideDown = [];
    f.advance(RETRY_BACKOFF_MS[0]);
    await selfUpdateTick(ON, state, f.io);
    expect(state.selfUpdate?.failed?.attempts).toBe(2);
    f.w.outsideDown = [QUOTA];
    f.advance(RETRY_BACKOFF_MS[1]);
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("attempt 3 of 3") });
    expect(state.selfUpdate?.failed).toMatchObject({ attempts: 2, retryAt: new Date(f.io.now() + RETRY_BACKOFF_MS[1]).toISOString() });
  });

  test("a retry for a reason that names no doctor check isn't probed, and goes ahead as before", async () => {
    const f = fake({ failStep: "typecheck", failResult: err(124), outsideDown: [QUOTA] });
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    expect(state.selfUpdate?.failed).toMatchObject({ reason: "timed out", attempts: 1 });
    f.advance(RETRY_BACKOFF_MS[0]);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("attempt 3 of 3") });
    expect(f.calls.filter((c) => c.startsWith("probe"))).toEqual([]);
    expect(mutating(f.calls)).toContain(`git merge --ff-only --quiet ${B}`);
  });

  test("a probe that can't tell lets a due retry go ahead, as before", async () => {
    const f = outage();
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    f.io.outsideFailing = async () => {
      throw new Error("gh: not found");
    };
    f.advance(RETRY_BACKOFF_MS[0]);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("attempt 3 of 3") });
    expect(mutating(f.calls)).toContain(`git merge --ff-only --quiet ${B}`);
    expect(f.logs.some((l) => l.includes(`couldn't check ${QUOTA} (gh: not found)`))).toBe(true);
  });

  /** The record the old code left on 2026-12-08: `transient` unset, attempts 3, held. */
  const incidentRecord = (at = new Date(T0).toISOString()): SelfUpdateState => ({
    target: B,
    since: at,
    checkedAt: at,
    failed: {
      target: B, from: A, step: "doctor", at,
      detail: "failed 3 times in a row for an outside reason (quota dashboard reachable); the last: exit 1: ✗ quota dashboard reachable — unknown: stale",
      reason: QUOTA, attempts: 3,
    },
  });

  test("an exhausted hold left by the old code: held while the check fails or before 2 h, then tried once more", async () => {
    const f = fake({ outsideDown: [QUOTA] });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: incidentRecord() };
    const from = `${new Date(T0 + RETRY_BACKOFF_MS[1]).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    // Its text everywhere names the check it waits on, and from when.
    const want = `tried again once ${QUOTA} passes again, from ${from}`;
    expect(recordedHold(ON, state.selfUpdate)).toContain(want);
    expect(describeSelfUpdate(ON, state.selfUpdate)).toEqual({ status: "fail", detail: expect.stringContaining(want) });
    expect(faultsOf(state)).toMatchObject([{ kind: "self-update", title: expect.stringContaining("launches are held"), action: expect.stringContaining(want) }]);

    // Before 2 h: held, not even probed.
    f.w.outsideDown = [];
    f.advance(RETRY_BACKOFF_MS[1] - MIN);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toEqual({ action: "hold", decision: expect.stringContaining(want) });
    expect(f.calls.filter((c) => c.startsWith("probe") || c.startsWith("exec"))).toEqual([]);
    expect(mutating(f.calls)).toEqual([]);
    // After 2 h but the feed still down: held.
    f.w.outsideDown = [QUOTA];
    f.advance(10 * 60 * MIN);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(f.calls).toContain(`probe ${QUOTA}`);
    expect(mutating(f.calls)).toEqual([]);
    expect(state.selfUpdate?.failed?.attempts).toBe(3);
    // Back: tried once more, and it goes in.
    f.w.outsideDown = [];
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "updated", from: A, to: B });
    expect(state.selfUpdate).toMatchObject({ last: { from: A, to: B } });
    expect(state.selfUpdate?.failed).toBeUndefined();
    expect(state.selfUpdate?.target).toBeUndefined();
    expect(f.logs.some((l) => l.includes(`${QUOTA} passes again; trying bbbbbbb once more after 3 failures`))).toBe(true);
  });

  test("an exhausted hold tried once more that fails for an outside reason again starts the usual retries", async () => {
    const f = fake({ failStep: "doctor", failResult: quotaDown });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: incidentRecord() };
    f.advance(RETRY_BACKOFF_MS[1]);
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("attempt 2 of 3") });
    expect(state.selfUpdate?.failed).toMatchObject({ transient: true, attempts: 1, retryAt: new Date(f.io.now() + RETRY_BACKOFF_MS[0]).toISOString() });
    expect(state.selfUpdate?.target).toBeUndefined();
    // A real failure on that try holds as any.
    const g = fake({ failStep: "bun test" });
    const held: { selfUpdate?: SelfUpdateState } = { selfUpdate: incidentRecord() };
    g.advance(RETRY_BACKOFF_MS[1]);
    expect(await selfUpdateTick(ON, held, g.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("failed at bun test; rolled back") });
    expect(held.selfUpdate?.failed).toEqual({ target: B, from: A, step: "bun test", at: expect.any(String), detail: "exit 1: 1 fail" });
  });

  test("an exhausted hold waits for idle and free memory like any update", async () => {
    const f = fake({ active: 1 });
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: incidentRecord() };
    f.advance(RETRY_BACKOFF_MS[1]);
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("waiting for 1 active job(s)") });
    expect(mutating(f.calls)).toEqual([]);
    // The record stays while it waits: if the feed fails again meanwhile, it's held on the failure, not updated.
    expect(state.selfUpdate?.failed).toMatchObject({ attempts: 3 });
    f.w.active = 0;
    f.w.outsideDown = [QUOTA];
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining(`tried again once ${QUOTA} passes again`) });
    expect(mutating(f.calls)).toEqual([]);
    f.w.outsideDown = [];
    // A dirty checkout skips it as any update, and keeps the record for the next look.
    f.w.dirty = true;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("uncommitted changes") });
    expect(state.selfUpdate?.failed).toMatchObject({ attempts: 3 });
    // --clear can still decline it then, though launches already go on.
    const cleared = structuredClone(state);
    expect(clearHold(cleared.selfUpdate)).toStartWith("released: bbbbbbb won't be retried");
    expect(cleared.selfUpdate).toMatchObject({ released: B });
    expect(cleared.selfUpdate?.failed).toBeUndefined();
    f.w.dirty = false;
    f.w.mem = 10;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold", decision: expect.stringContaining("waiting for free memory") });
    f.w.mem = 4000;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "updated" });
  });

  test("holds that aren't on outside checks only, a failed rollback, a probe that can't tell and --clear stay as before", async () => {
    const at = new Date(T0).toISOString();
    const records: [string, SelfUpdateState["failed"]][] = [
      ["a real failure", { target: B, from: A, step: "bun test", at, detail: "exit 1: 1 fail" }],
      ["3 timeouts", { target: B, from: A, step: "typecheck", at, detail: "x", reason: "timed out", attempts: 3 }],
      ["a doctor failure that isn't outside", { target: B, from: A, step: "doctor", at, detail: "x", reason: "this machine's config", attempts: 3 }],
      ["a failed rollback", { target: B, from: A, step: "doctor", at, detail: "x", reason: QUOTA, attempts: 3, rollbackError: "index.lock" }],
      ["a record without attempts", { target: B, from: A, step: "doctor", at, detail: "exit 1: ✗ quota dashboard reachable" }],
    ];
    for (const [what, failed] of records) {
      const f = fake();
      const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: B, since: at, failed } };
      f.advance(24 * 60 * MIN);
      const r = await selfUpdateTick(ON, state, f.io);
      expect({ what, action: r.action }).toEqual({ what, action: "hold" });
      expect({ what, calls: f.calls.filter((c) => c.startsWith("probe") || c.startsWith("exec") || /^git (merge|reset) /.test(c)) }).toEqual({ what, calls: [] });
      expect(describeSelfUpdate(ON, state.selfUpdate).detail).not.toContain("tried again once");
    }
    // A probe that can't tell keeps the hold.
    const f = fake();
    f.io.outsideFailing = async () => {
      throw new Error("no answer");
    };
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: incidentRecord() };
    f.advance(RETRY_BACKOFF_MS[1]);
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "hold" });
    expect(mutating(f.calls)).toEqual([]);
    // --clear releases it as before: that sha isn't installed.
    expect(clearHold(state.selfUpdate)).toStartWith("released: launches continue");
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("released by the owner") });
    expect(mutating(f.calls)).toEqual([]);
  });

  test("a target that changes how the checks are made isn't judged by the running code's probe", async () => {
    // A due retry goes ahead, as before the probe existed.
    const f = fake({ failStep: "doctor", failResult: quotaDown, outsideDown: [QUOTA], checksChanged: true });
    const state: { selfUpdate?: SelfUpdateState } = {};
    await selfUpdateTick(ON, state, f.io);
    f.advance(RETRY_BACKOFF_MS[0]);
    f.calls.length = 0;
    expect(await selfUpdateTick(ON, state, f.io)).toMatchObject({ action: "none", note: expect.stringContaining("attempt 3 of 3") });
    expect(f.calls.filter((c) => c.startsWith("probe"))).toEqual([]);
    expect(mutating(f.calls)).toContain(`git merge --ff-only --quiet ${B}`);
    expect(f.logs.some((l) => l.includes(`bbbbbbb changes how ${QUOTA} is checked`))).toBe(true);
    // An exhausted hold stays held.
    const g = fake({ checksChanged: true });
    const held: { selfUpdate?: SelfUpdateState } = { selfUpdate: incidentRecord() };
    g.advance(RETRY_BACKOFF_MS[1]);
    expect(await selfUpdateTick(ON, held, g.io)).toMatchObject({ action: "hold" });
    expect(g.calls.filter((c) => c.startsWith("probe"))).toEqual([]);
    expect(mutating(g.calls)).toEqual([]);
    expect(g.calls).toContain(`git diff --quiet ${A} ${B} -- ${probeFiles([QUOTA]).join(" ")}`);
    // Each check has its own files: the webhook's refusal record and reader, the quota's config and feed.
    expect(probeFiles([QUOTA])).toEqual(["src/doctor.ts", "src/outsidechecks.ts", "config.json", "src/config.ts", "src/quota.ts", "src/cliproxy.ts"]);
    expect(probeFiles([OUTSIDE_CHECKS.webhook, OUTSIDE_CHECKS.gh])).toEqual(["src/doctor.ts", "src/outsidechecks.ts", "src/store.ts", "src/pump.ts", "src/config.ts"]);
  });

  test("outsideChecksIn reads only reasons made of doctor's outside checks", () => {
    expect(outsideChecksIn(QUOTA)).toEqual([QUOTA]);
    expect(outsideChecksIn(`${OUTSIDE_CHECKS.gh}, ${OUTSIDE_CHECKS.webhook}`)).toEqual([OUTSIDE_CHECKS.gh, OUTSIDE_CHECKS.webhook]);
    for (const r of [undefined, "", "timed out", "the heavy lock stayed busy", "out of time for the update", `${QUOTA}, this machine's config`]) expect(outsideChecksIn(r)).toEqual([]);
  });

  test("the tick's probe uses doctor's predicates over its own webhook record and quota reading, and probes only what it's asked", async () => {
    const hook = "https://hooks.example.test/secret";
    const cfg = { owners: ["o"] } as unknown as Config;
    let quotaState: QuotaView["state"] = "unknown";
    let quotaReads = 0;
    const tio = { readWebhook: () => hook, fetchQuota: async () => (quotaReads++, { state: quotaState, maxWorkers: 0, teamAllowed: false, codexReview: false, detail: "" }) as QuotaView };
    const st: Pick<State, "webhookError"> = {};
    const probe = outsideProbe(cfg, st, tio);
    expect(await failingOutsideChecks([QUOTA], probe)).toEqual([QUOTA]);
    quotaState = "normal";
    expect(await failingOutsideChecks([QUOTA], probe)).toEqual([]);
    expect(await failingOutsideChecks([OUTSIDE_CHECKS.webhook], probe)).toEqual([]);
    recordWebhookFailure(st as State, hook, 404, "hook_not_found");
    expect(await failingOutsideChecks([OUTSIDE_CHECKS.webhook, QUOTA], probe)).toEqual([OUTSIDE_CHECKS.webhook]);
    expect(quotaReads).toBe(3);
    // A recorded refusal for another URL isn't this webhook's.
    expect(await failingOutsideChecks([OUTSIDE_CHECKS.webhook], outsideProbe(cfg, st, { ...tio, readWebhook: () => "https://hooks.example.test/new" }))).toEqual([]);
    // No URL configured isn't a recovery.
    expect(await failingOutsideChecks([OUTSIDE_CHECKS.webhook], outsideProbe(cfg, {}, { ...tio, readWebhook: () => null }))).toEqual([OUTSIDE_CHECKS.webhook]);
  });
});

describe("self-update never touches the owner's PAUSED file", () => {
  test("the module has no way to write it", async () => {
    const src = await Bun.file(join(import.meta.dir, "..", "src", "selfupdate.ts")).text();
    expect(src).not.toMatch(/writeFileSync|rmSync|unlinkSync|renameSync/);
    expect(src.match(/PATHS\.paused/g)).toEqual(["PATHS.paused"]); // only existsSync(PATHS.paused)
    expect(src).toContain("existsSync(PATHS.paused)");
  });
});

describe("the real runner's time limit", () => {
  test("kills a step's whole process tree, even one that left its process group (agentctl heavy's own timeout)", async () => {
    const io = realSelfUpdateIO(() => {}, tmpdir());
    const started = Date.now();
    // GNU timeout puts itself in a new process group, as `agentctl heavy` does inside a step.
    const r = await io.exec(["bash", "-c", "timeout 30 sleep 30; echo after"], 500);
    expect(r.code).toBe(124);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(r.stdout).not.toContain("after");
  });
  test("passes a step's own exit code and output through", async () => {
    const io = realSelfUpdateIO(() => {}, tmpdir());
    expect(await io.exec(["bash", "-c", "echo out; echo err >&2; exit 3"], 5_000)).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
  });
});

// A real bare "origin" and a clone of it standing in for the live checkout, one commit behind.
describe("self-update against a real clone", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "selfupdate-"));
    const origin = join(dir, "origin.git");
    const live = join(dir, "live");
    const work = join(dir, "work");
    const git = (cwd: string, ...a: string[]) => runOk(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a]).trim();
    runOk(["git", "init", "--bare", "-q", "-b", "main", origin]);
    runOk(["git", "clone", "-q", origin, work]);
    writeFileSync(join(work, "a"), "1");
    writeFileSync(join(work, "bun.lock"), "lock 1");
    git(work, "add", ".");
    git(work, "commit", "-qm", "one");
    git(work, "push", "-q", "origin", "main");
    runOk(["git", "clone", "-q", origin, live]);
    writeFileSync(join(work, "a"), "2");
    git(work, "commit", "-qam", "two");
    git(work, "push", "-q", "origin", "main");
    const execs: string[][] = [];
    let failStep = "";
    let duringVerify: (() => void) | undefined;
    const io: SelfUpdateIO = {
      git: async (args, timeoutMs) => run(["git", "-C", live, ...args], { timeoutMs }),
      exec: async (cmd) => {
        execs.push(cmd);
        duringVerify?.();
        duringVerify = undefined;
        return cmd.includes(failStep) ? err(1, "1 fail") : ok();
      },
      activeJobs: () => 0,
      paused: () => false,
      freeMemMb: () => 4000,
      persist: () => {},
      log: () => {},
      now: () => Date.now(),
      bun: "bun",
      outsideFailing: async () => [],
      releasedOnDisk: () => undefined,
    };
    const fail = (step: string) => (failStep = step);
    /** Runs once, as the first verification step starts: what the owner does in the live checkout meanwhile. */
    const during = (fn: () => void) => (duringVerify = fn);
    return { live, work, git, io, execs, fail, during, head: () => git(live, "rev-parse", "HEAD"), originMain: () => git(work, "rev-parse", "HEAD") };
  }

  test("detects one commit behind, fast-forwards, and leaves the tree clean", async () => {
    const t = setup();
    const old = t.head();
    const d = await detect(t.io);
    expect(d).toMatchObject({ relation: "behind", branch: "main", defaultBranch: "main", head: old, target: t.originMain(), dirty: false });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "updated", from: old, to: t.originMain() });
    expect(t.head()).toBe(t.originMain());
    expect(t.execs.map((c) => c.slice(1).join(" "))).toEqual(["agentctl.ts heavy -- bun test", "agentctl.ts heavy -- bun run typecheck", "agentctl.ts doctor"]);
    expect(t.git(t.live, "status", "--porcelain")).toBe("");
    expect((await detect(t.io)).relation).toBe("up-to-date");
  });

  test("a failing check rolls the real checkout back to the old sha", async () => {
    const t = setup();
    const old = t.head();
    t.fail("doctor");
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "hold" });
    expect(t.head()).toBe(old);
    expect(t.git(t.live, "status", "--porcelain")).toBe("");
    expect(state.selfUpdate?.failed).toMatchObject({ step: "doctor", target: t.originMain(), from: old });
  });

  test("an edit during the verify window to a file the update didn't touch survives the rollback", async () => {
    const t = setup();
    const old = t.head();
    t.fail("doctor");
    t.during(() => writeFileSync(join(t.live, "bun.lock"), "owner's edit"));
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "hold", decision: expect.stringContaining(`rolled back to ${old.slice(0, 7)}`) });
    expect(t.head()).toBe(old);
    expect(await Bun.file(join(t.live, "bun.lock")).text()).toBe("owner's edit");
    expect(await Bun.file(join(t.live, "a")).text()).toBe("1");
    expect(state.selfUpdate?.failed?.rollbackError).toBeUndefined();
  });

  test("an edit during the verify window to a file the update changed: no reset, edit intact, launches held", async () => {
    const t = setup();
    t.fail("doctor");
    t.during(() => writeFileSync(join(t.live, "a"), "owner's edit"));
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "hold" });
    expect(t.head()).toBe(t.originMain());
    expect(await Bun.file(join(t.live, "a")).text()).toBe("owner's edit");
    expect(state.selfUpdate?.failed?.rollbackError).toContain("wasn't reset");
    expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("fail");
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "hold" });
    expect(await Bun.file(join(t.live, "a")).text()).toBe("owner's edit");
  });

  test("a commit during the verify window stays HEAD: no reset, launches held", async () => {
    const t = setup();
    t.fail("doctor");
    t.during(() => {
      writeFileSync(join(t.live, "b"), "owner's work");
      t.git(t.live, "add", "b");
      t.git(t.live, "commit", "-qm", "owner");
    });
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "hold" });
    const mine = t.git(t.live, "log", "-1", "--format=%s");
    expect(mine).toBe("owner");
    expect(t.git(t.live, "rev-parse", "HEAD~1")).toBe(t.originMain());
    expect(await Bun.file(join(t.live, "b")).text()).toBe("owner's work");
    expect(state.selfUpdate?.failed).toMatchObject({ step: "doctor", rollbackError: expect.stringContaining("so it wasn't reset") });
    expect(describeSelfUpdate(ON, state.selfUpdate).status).toBe("fail");
  });

  test("an interrupted update never restores a file the owner deleted since", async () => {
    const t = setup();
    const old = t.head();
    t.git(t.live, "fetch", "-q", "origin");
    t.git(t.live, "merge", "--ff-only", "-q", t.originMain());
    rmSync(join(t.live, "a"));
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: t.originMain(), since: new Date().toISOString(), updating: { from: old, to: t.originMain(), at: new Date().toISOString() } } };
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "hold" });
    expect(t.head()).toBe(t.originMain());
    expect(existsSync(join(t.live, "a"))).toBe(false);
    expect(state.selfUpdate?.failed).toMatchObject({ step: "interrupted", rollbackError: expect.stringContaining("uncommitted changes to a,") });
  });

  test("an interrupted update never drops content the owner staged since", async () => {
    const t = setup();
    t.git(t.live, "fetch", "-q", "origin");
    const old = t.head();
    t.git(t.live, "merge", "--ff-only", "-q", t.originMain());
    writeFileSync(join(t.live, "bun.lock"), "staged by the owner");
    t.git(t.live, "add", "bun.lock");
    writeFileSync(join(t.live, "bun.lock"), "lock 1");
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: t.originMain(), since: new Date().toISOString(), updating: { from: old, to: t.originMain(), at: new Date().toISOString() } } };
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "hold" });
    expect(t.head()).toBe(t.originMain());
    expect(t.git(t.live, "show", ":bun.lock")).toBe("staged by the owner");
    expect(state.selfUpdate?.failed?.rollbackError).toContain("staged changes to bun.lock");
  });

  test("an interrupted update with an edit to a file it didn't change rolls back and keeps the edit", async () => {
    const t = setup();
    const old = t.head();
    t.git(t.live, "fetch", "-q", "origin");
    t.git(t.live, "merge", "--ff-only", "-q", t.originMain());
    writeFileSync(join(t.live, "bun.lock"), "owner's edit");
    const state: { selfUpdate?: SelfUpdateState } = { selfUpdate: { target: t.originMain(), since: new Date().toISOString(), updating: { from: old, to: t.originMain(), at: new Date().toISOString() } } };
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "hold" });
    expect(t.head()).toBe(old);
    expect(await Bun.file(join(t.live, "bun.lock")).text()).toBe("owner's edit");
    expect(state.selfUpdate?.failed?.rollbackError).toBeUndefined();
  });

  test("tracked changes in the live checkout are left exactly as they are", async () => {
    const t = setup();
    const old = t.head();
    writeFileSync(join(t.live, "a"), "owner's edit");
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "none", note: expect.stringContaining("uncommitted changes") });
    expect(t.head()).toBe(old);
    expect(await Bun.file(join(t.live, "a")).text()).toBe("owner's edit");
    expect(t.git(t.live, "stash", "list")).toBe("");
    expect(t.execs).toEqual([]);
  });

  test("diverged: a local commit the origin doesn't have blocks the fast-forward", async () => {
    const t = setup();
    writeFileSync(join(t.live, "b"), "local");
    t.git(t.live, "add", "b");
    t.git(t.live, "commit", "-qm", "local");
    const local = t.head();
    const state: { selfUpdate?: SelfUpdateState } = {};
    expect(await selfUpdateTick(ON, state, t.io)).toMatchObject({ action: "none", note: expect.stringContaining("diverged") });
    expect(t.head()).toBe(local);
  });
});

// The tick lock is a real folder in AGENT_HOME, so these run in their own process on a scratch state folder.
describe("self-update --clear and the tick lock", () => {
  let out: Record<string, any>;
  beforeAll(() => {
    const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "self-update-clear.ts")], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "su-clear-test-")) }, stdout: "pipe", stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    out = JSON.parse(p.stdout.toString());
  });

  test("while a tick holds the lock: refuses after the wait, names the running tick, and changes nothing", () => {
    expect(out.busy).toMatchObject({ ok: false, unchanged: true, lockKept: true });
    expect(out.busy.message).toStartWith("a tick is running right now; try again in a minute");
    expect(out.busy.ms).toBeGreaterThanOrEqual(250);
  });
  test("with the lock free: releases as before, and lets go of the lock", () => {
    expect(out.free).toMatchObject({ ok: true, lockGone: true });
    expect(out.free.message).toStartWith("released: launches continue on the code the checkout holds now; bbbbbbb won't be installed");
    expect(out.free.selfUpdate).toEqual({ released: B, checkedAt: "2026-12-08T09:00:00.000Z" });
  });
  test("a tick that finishes during the wait: released then", () => {
    expect(out.waited).toMatchObject({ ok: true, released: B, lockGone: true });
  });
  test("a lock left by a crashed tick is taken over", () => {
    expect(out.stale).toMatchObject({ ok: true, released: B, lockGone: true });
  });
  test("selfUpdate off: a kept record is removed whole", () => {
    expect(out.off).toMatchObject({ ok: true, hasRecord: false });
    expect(out.off.message).toStartWith("removed the record of the interrupted update to bbbbbbb");
  });
  test("a fresh lock is never taken over", () => {
    expect(out.fresh).toEqual({ taken: false, kept: true, recoverLeft: false });
  });
  test("a holder whose lock was taken over as stale leaves the new holder's lock alone", () => {
    expect(out.overrun).toEqual({ otherKept: true, recoverLeft: false });
  });
  test("the lock is let go when the work throws", () => {
    expect(out.throws).toEqual({ threw: true, lockGone: true });
  });
});
