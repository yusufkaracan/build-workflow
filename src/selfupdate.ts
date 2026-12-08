// Opt-in self-update of the live checkout (the one agentctl.ts runs from) after the owner merges into its default
// branch. Fast-forward only, never over uncommitted work, verified with the new code's own tests, typecheck and
// doctor, and rolled back if any of them fails. Everything outside the decision comes in through SelfUpdateIO.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { PATHS, REPO_ROOT, type Config } from "./config";
import { OUTSIDE_CHECKS, outsideChecksIn, type OutsideCheck } from "./outsidechecks";
import { killTree, log, memAvailableMb, type Result } from "./sh";
import { ACTIVE, listJobs, loadState, updateState, withTickLock } from "./store";

export type SelfUpdateSkip = "dirty" | "diverged" | "branch";

/** state.json's `selfUpdate`. Only the pump's tick writes it, except `agentctl self-update --clear`. */
export type SelfUpdateState = {
  /** The origin sha launches are held for, while set. */
  target?: string;
  /** When the hold for `target` started. */
  since?: string;
  /** An update in progress. Left behind only if the tick died mid-update; the next tick rolls it back. */
  updating?: { from: string; to: string; at: string };
  /**
   * The last update that failed and was rolled back. Its target isn't retried, unless it failed for an outside reason,
   * or it failed MAX_TRANSIENT_ATTEMPTS times on doctor's outside checks only and those pass again (recheckable).
   */
  failed?: FailedUpdate;
  /** An origin sha the owner released with `agentctl self-update --clear`: launches go on with the current code. */
  released?: string;
  /** Why the last check didn't update (and didn't hold). */
  skipped?: { reason: SelfUpdateSkip; target?: string; detail: string; at: string };
  /** `git fetch` has been failing since then; the check uses the last fetched origin meanwhile. */
  fetchError?: { message: string; since: string };
  /** When the live checkout was last checked. */
  checkedAt?: string;
  /** The last successful update. */
  last?: { from: string; to: string; at: string };
};

export type FailedUpdate = {
  target: string;
  from: string;
  step: string;
  at: string;
  detail?: string;
  rollbackError?: string;
  /**
   * It failed for an outside reason (transientReason), so the same target is tried again at `retryAt`, and launches
   * go on against the rolled-back code meanwhile. Never set with `rollbackError`. Older code ignores these fields
   * and treats the record as a failure that holds.
   */
  transient?: true;
  /** The outside reason, in a few words: the doctor checks that failed, a busy heavy lock, a timeout. */
  reason?: string;
  /** How many times in a row the target failed for an outside reason, this one included. */
  attempts?: number;
  retryAt?: string;
};

export type SelfUpdateIO = {
  /** Runs git in the live checkout. Never prompts. */
  git(args: string[], timeoutMs: number): Promise<Result>;
  /** Runs one verification step in the live checkout (a fresh process, so it runs the new code). */
  exec(cmd: string[], timeoutMs: number): Promise<Result>;
  /** Jobs launched or running right now. */
  activeJobs(): number;
  /** The owner's PAUSED file is present. Only read: this module never creates or removes it. */
  paused(): boolean;
  freeMemMb(): number;
  /** Write state.selfUpdate to state.json now, so a tick killed mid-update leaves the hold and `updating` behind. */
  persist(su: SelfUpdateState): void;
  log(msg: string): void;
  now(): number;
  /** The bun executable the steps run with. */
  bun: string;
  /**
   * Of `labels`, the OUTSIDE_CHECKS failing right now, by doctor's own predicates. Only those are probed. Throws when
   * it can't tell: then a due retry goes ahead and an exhausted hold stays, as before this existed.
   */
  outsideFailing(labels: OutsideCheck[]): Promise<OutsideCheck[]>;
  /**
   * state.json's `selfUpdate.released` as it is on disk now, not in the tick's copy. Read just before an update starts,
   * so a release written after the tick loaded the state (by a `--clear` that didn't wait for the tick lock) still wins.
   */
  releasedOnDisk(): string | undefined;
};

/**
 * What the tick does next:
 *  - none: launch as usual (`note` says why nothing was updated, for the tick status)
 *  - hold: keep reaping and the other bookkeeping, but launch nothing; `decision` is the tick decision
 *  - updated: the checkout now holds new code; end the tick without launching on the old code still in memory
 */
export type SelfUpdateOutcome =
  | { action: "off" | "paused" }
  | { action: "none"; note: string }
  | { action: "hold"; decision: string }
  | { action: "updated"; from: string; to: string; decision: string };

export const short = (sha: string) => sha.slice(0, 7);

const GIT_MS = 30_000;
const FETCH_MS = 120_000;
const MERGE_MS = 60_000;
/**
 * The whole update (merge, install, tests, typecheck, doctor) has to finish well inside agent-pump.service's
 * TimeoutStartSec (15 min), which kills the tick; an update cut off there is rolled back by the next tick.
 */
export const UPDATE_BUDGET_MS = 11 * 60_000;

/** The verification steps, in order, with each one's own time limit. `install` runs only when bun.lock changed. */
export function steps(bun: string): { name: string; cmd: string[]; capMs: number }[] {
  return [
    { name: "bun install", cmd: [bun, "install", "--frozen-lockfile"], capMs: 4 * 60_000 },
    { name: "bun test", cmd: [bun, "agentctl.ts", "heavy", "--", bun, "test"], capMs: 5 * 60_000 },
    { name: "typecheck", cmd: [bun, "agentctl.ts", "heavy", "--", bun, "run", "typecheck"], capMs: 4 * 60_000 },
    { name: "doctor", cmd: [bun, "agentctl.ts", "doctor"], capMs: 2 * 60_000 },
  ];
}

/** Keep URLs and long output out of state.json, the digest and the dashboard. */
const clean = (s: string, max = 300) => {
  const t = s.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").replace(/\s+/g, " ").trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
};
/** What a failed command said: its ✗ lines if it printed any (doctor), otherwise the end of its output. */
const failure = (r: Result) => {
  const out = `${r.stdout}\n${r.stderr}`;
  const crosses = out.split("\n").filter((l) => l.startsWith("✗"));
  return clean(`exit ${r.code}${r.code === 124 ? " (timed out)" : ""}: ${crosses.length ? crosses.join("; ") : out}`);
};

/** `agentctl heavy`'s exit when it gave up waiting for the machine-wide lock: HEAVY_LOCK_TIMEOUT in src/helpers.ts (not
 * imported from there: helpers.ts loads faults.ts, which loads this module). A test keeps the two equal. */
export const HEAVY_LOCK_EXIT = 75;
/** What `agentctl heavy` prints with that exit, and only then: a command it started that exits 75 passes through without it. */
export const HEAVY_LOCK_MESSAGE = "agentctl heavy: gave up waiting";
/** How many times in a row one target may fail for an outside reason; the last of them holds launches like any failure. */
export const MAX_TRANSIENT_ATTEMPTS = 3;
/** The wait before the next try after the 1st, 2nd, … failure for an outside reason. */
export const RETRY_BACKOFF_MS = [30 * 60_000, 2 * 60 * 60_000];
/**
 * The files behind each of doctor's outside checks and the config they read (doctor.ts and outsidechecks.ts are behind
 * all of them). When the target changes one, its doctor may test something else than the tick's probe (the
 * rolled-back code) does, e.g. another quota feed or another way to match a refused webhook: then the probe can't
 * tell, and a due retry goes ahead and an exhausted hold stays, as before the probe existed.
 */
export const OUTSIDE_PROBE_FILES: Record<OutsideCheck, string[]> = {
  [OUTSIDE_CHECKS.gh]: [],
  [OUTSIDE_CHECKS.webhook]: ["src/store.ts", "src/pump.ts", "src/config.ts"],
  [OUTSIDE_CHECKS.quota]: ["config.json", "src/config.ts", "src/quota.ts", "src/cliproxy.ts"],
  [OUTSIDE_CHECKS.timer]: [],
};
/** The files behind the given checks, in a stable order. */
export const probeFiles = (checks: OutsideCheck[]) => ["src/doctor.ts", "src/outsidechecks.ts", ...new Set(checks.flatMap((c) => OUTSIDE_PROBE_FILES[c]))];
/** The wait after the given number of failures in a row for an outside reason. */
const backoffAfter = (attempts: number) => RETRY_BACKOFF_MS[Math.max(1, Math.min(attempts, RETRY_BACKOFF_MS.length)) - 1];

/**
 * Why a failed verification step would likely pass on another try of the same sha, or null when it's a real failure
 * (the new code's fault, so the same sha would fail the same way). Outside reasons: the update ran out of its time
 * budget (`r` is "out of time"), a step timed out (exit 124), `agentctl heavy` gave up waiting for the lock another
 * job holds (exit 75 with heavy's own message, so the step never started), or doctor failed only on OUTSIDE_CHECKS. A merge or an interrupted update is never one.
 */
export function transientReason(step: string, r: Result | "out of time"): string | null {
  if (!steps("bun").some((s) => s.name === step)) return null;
  if (r === "out of time") return "out of time for the update";
  if (r.code === HEAVY_LOCK_EXIT && `${r.stdout}\n${r.stderr}`.includes(HEAVY_LOCK_MESSAGE)) return "the heavy lock stayed busy";
  if (r.code === 124) return "timed out";
  if (step !== "doctor") return null;
  const outside: string[] = Object.values(OUTSIDE_CHECKS);
  // renderChecks' lines: `✗ <label>` or `✗ <label> — <detail>`.
  const crossed = `${r.stdout}\n${r.stderr}`.split("\n").filter((l) => l.startsWith("✗")).map((l) => l.slice(1).split(" — ")[0].trim());
  return crossed.length && crossed.every((c) => outside.includes(c)) ? crossed.join(", ") : null;
}

class StepFailed extends Error {
  constructor(readonly step: string, readonly detail: string, readonly reason: string | null = null) {
    super(`${step} failed: ${detail}`);
  }
}

export type Detection =
  | { relation: "off-branch"; branch: string; defaultBranch: string }
  | { relation: "up-to-date" | "behind" | "ahead" | "diverged"; branch: string; defaultBranch: string; head: string; target: string; dirty: boolean; fetchError?: string };

/** Origin's default branch, as the live checkout knows it, else as origin says. Fetches nothing. */
export async function originDefaultBranch(io: Pick<SelfUpdateIO, "git">, lsRemoteMs = FETCH_MS): Promise<string> {
  const originHead = await io.git(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], GIT_MS);
  const known = originHead.code === 0 ? originHead.stdout.trim().replace(/^origin\//, "") : "";
  if (known) return known;
  // A clone made without origin/HEAD (e.g. by `git init` + `remote add`): ask origin itself.
  const r = await io.git(["ls-remote", "--symref", "origin", "HEAD"], lsRemoteMs);
  const asked = r.stdout.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1] ?? "";
  if (!asked) throw new Error("can't tell origin's default branch");
  return asked;
}

/** Where the live checkout stands against origin/<default>, after a quiet fetch. Changes nothing but the remote-tracking refs. */
export async function detect(io: Pick<SelfUpdateIO, "git">): Promise<Detection> {
  const out = async (args: string[], ms = GIT_MS) => {
    const r = await io.git(args, ms);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${clean(r.stderr || r.stdout, 160)}`);
    return r.stdout.trim();
  };
  const branch = (await io.git(["symbolic-ref", "--short", "-q", "HEAD"], GIT_MS)).stdout.trim();
  const fetch = await io.git(["fetch", "--quiet", "origin"], FETCH_MS);
  const fetchError = fetch.code === 0 ? undefined : clean(fetch.stderr || fetch.stdout || `exit ${fetch.code}`, 160);
  const defaultBranch = await originDefaultBranch(io);
  if (branch !== defaultBranch) return { relation: "off-branch", branch: branch || "a detached HEAD", defaultBranch };
  const head = await out(["rev-parse", "--verify", "HEAD^{commit}"]);
  const target = await out(["rev-parse", "--verify", `refs/remotes/origin/${defaultBranch}^{commit}`]);
  const dirty = (await out(["status", "--porcelain", "--untracked-files=no"])) !== "";
  const base = { branch, defaultBranch, head, target, dirty, ...(fetchError ? { fetchError } : {}) };
  if (head === target) return { relation: "up-to-date", ...base };
  const ancestor = async (a: string, b: string) => {
    const r = await io.git(["merge-base", "--is-ancestor", a, b], GIT_MS);
    if (r.code > 1) throw new Error(`git merge-base failed: ${clean(r.stderr, 160)}`);
    return r.code === 0;
  };
  if (await ancestor(head, target)) return { relation: "behind", ...base };
  return { relation: (await ancestor(target, head)) ? "ahead" : "diverged", ...base };
}

const utc = (iso?: string) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "?");

/** A failure that's retried later rather than holding launches. */
export const pendingRetry = (f: FailedUpdate | undefined): f is FailedUpdate & { transient: true } => !!f?.transient && !f.rollbackError;

/** "quota dashboard reachable passes" / "gh is authenticated and webhook accepting launches pass". */
const passAgain = (checks: string[]) => `${checks.join(" and ")} pass${checks.length > 1 ? "" : "es"} again`;

/**
 * What a failure retried later says: the tick's note, `status`, doctor and the digest. A retry for an outside check
 * goes ahead only once that check passes: until then it's put off by a backoff step, without spending the attempt.
 */
export const retryNote = (f: FailedUpdate) => {
  const checks = outsideChecksIn(f.reason);
  return `self-update to ${short(f.target)} failed at ${f.step} (${f.reason ?? "an outside reason"}); retrying at ${utc(f.retryAt)}${checks.length ? ` once ${passAgain(checks)}` : ""}, attempt ${(f.attempts ?? 1) + 1} of ${MAX_TRANSIENT_ATTEMPTS}; launches continue on ${short(f.from)}`;
};

/**
 * A hold left by MAX_TRANSIENT_ATTEMPTS failures in a row on doctor's outside checks only (a record older code wrote
 * looks the same). Once those checks pass again, and the last backoff step has passed since the last try, the same
 * target is tried once more as a fresh attempt.
 */
const recheckable = (f: FailedUpdate) => !f.rollbackError && !f.transient && (f.attempts ?? 0) >= MAX_TRANSIENT_ATTEMPTS && outsideChecksIn(f.reason).length > 0;
/** The earliest a recheckable hold is tried again. */
const recheckAt = (f: FailedUpdate) => Date.parse(f.at) + RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1];

/** For a hold that's tried again once its outside checks pass (recheckable): when, and on what. Else null. */
export const recheckNote = (f: FailedUpdate) =>
  recheckable(f) ? `tried again once ${passAgain(outsideChecksIn(f.reason))}, from ${utc(new Date(recheckAt(f)).toISOString())}` : null;

/** The tick decision while a failed update holds launches. */
const failedDecision = (f: FailedUpdate) => {
  if (f.rollbackError)
    return `holding launches: self-update to ${short(f.target)} failed at ${f.step}; rollback to ${short(f.from)} didn't complete (held until you've checked the checkout and run \`agentctl self-update --clear\`)`;
  const recheck = recheckNote(f);
  const again = recheck ? `${recheck}; ` : "";
  return `holding launches: self-update to ${short(f.target)} failed at ${f.step}${f.attempts && f.attempts >= MAX_TRANSIENT_ATTEMPTS ? ` (${f.attempts} times in a row: ${f.reason ?? "an outside reason"})` : ""}; rolled back to ${short(f.from)} (${again}a newer commit on origin is tried automatically; \`agentctl self-update --clear\` launches on the current code)`;
};

/**
 * The self-update part of a tick. Call it under the tick lock, outside a dry run. It changes only state.selfUpdate,
 * the live checkout (fast-forward or rollback) and its node_modules.
 */
export async function selfUpdateTick(cfg: Pick<Config, "selfUpdate" | "minFreeMemMb">, state: { selfUpdate?: SelfUpdateState }, io: SelfUpdateIO): Promise<SelfUpdateOutcome> {
  if (!cfg.selfUpdate) {
    // Off means off: no git at all, and nothing recorded earlier holds launches. Only a record that still needs the
    // owner stays (an interrupted update, a rollback that didn't complete), without its hold, until they clear it.
    const kept = unrecovered(state.selfUpdate);
    if (kept) state.selfUpdate = kept;
    else delete state.selfUpdate;
    return { action: "off" };
  }
  // The owner's pause wins: no fetch, no merge, and the recorded state stays as it is.
  if (io.paused()) return { action: "paused" };
  const su: SelfUpdateState = (state.selfUpdate ??= {});
  const at = () => new Date(io.now()).toISOString();
  const releaseHold = () => {
    delete su.target;
    delete su.since;
  };
  /** Of the outside checks `f` failed on, the ones still failing; [] when it named none; null when it can't tell. */
  const stillFailing = async (f: FailedUpdate): Promise<OutsideCheck[] | null> => {
    const named = outsideChecksIn(f.reason);
    if (!named.length) return [];
    try {
      const same = await io.git(["diff", "--quiet", f.from, f.target, "--", ...probeFiles(named)], GIT_MS);
      if (same.code !== 0) {
        io.log(`self-update: ${short(f.target)} changes how ${named.join(", ")} ${named.length > 1 ? "are" : "is"} checked, so the running code can't tell whether ${named.length > 1 ? "they pass" : "it passes"} for it`);
        return null;
      }
      return await io.outsideFailing(named);
    } catch (e) {
      io.log(`self-update: couldn't check ${named.join(", ")} (${clean((e as Error).message, 200)})`);
      return null;
    }
  };
  const skip = (reason: SelfUpdateSkip, detail: string, target?: string): SelfUpdateOutcome => {
    releaseHold();
    if (su.skipped?.reason !== reason || su.skipped.target !== target) io.log(`self-update: ${detail}`);
    su.skipped = { reason, detail, at: at(), ...(target ? { target } : {}) };
    return { action: "none", note: detail };
  };

  try {
    if (su.updating && !su.target) {
      // Kept while `selfUpdate` was off (unrecovered): the owner may have repaired the checkout by hand since, and a
      // checkout they accepted at the update's commit looks the same as one the update left there. So no rollback now:
      // hold until they've looked and run `agentctl self-update --clear`, as after a rollback that didn't complete.
      const { from, to } = su.updating;
      delete su.updating;
      su.failed = { target: to, from, step: "interrupted", at: at(), detail: "the tick running the update stopped before it finished, and selfUpdate was off since", rollbackError: "not rolled back: it was interrupted while selfUpdate was off, so the checkout may have been changed by hand since" };
      Object.assign(su, { target: to, since: su.failed.at });
      io.log(`self-update to ${short(to)} was interrupted while selfUpdate was off; not rolled back; launches held until \`agentctl self-update --clear\``);
      return { action: "hold", decision: failedDecision(su.failed) };
    }
    if (su.updating) {
      const r = await recoverInterrupted(su, io, at);
      if (r) return r;
    }
    if (su.failed?.rollbackError) {
      // The checkout may still hold the rejected code (or the owner's, untouched): nothing about it counts as checked
      // until the owner has looked. Only `agentctl self-update --clear` ends this hold, not ancestry or a newer sha.
      if (!su.target) Object.assign(su, { target: su.failed.target, since: su.since ?? su.failed.at });
      return { action: "hold", decision: failedDecision(su.failed) };
    }
    const d = await detect(io);
    su.checkedAt = at();
    if (d.relation !== "off-branch" && d.fetchError) {
      su.fetchError = { message: d.fetchError, since: su.fetchError?.since ?? at() };
      io.log(`self-update: git fetch failed (${d.fetchError}); checking against the last fetched origin`);
    } else delete su.fetchError;

    if (d.relation === "off-branch") return skip("branch", `live checkout is on ${d.branch}, not ${d.defaultBranch}; self-update waits until it's back`);
    if (d.relation === "up-to-date" || d.relation === "ahead") {
      // Up to date, by this or by a manual pull: whatever was held, failed or skipped is over.
      for (const k of ["target", "since", "failed", "released", "skipped"] as const) delete su[k];
      return { action: "none", note: d.relation === "up-to-date" ? "live checkout is up to date" : `live checkout is ahead of origin/${d.defaultBranch}` };
    }
    if (d.relation === "diverged") {
      delete su.failed;
      return skip("diverged", `live checkout has diverged from origin/${d.defaultBranch}; update to ${short(d.target)} skipped`, d.target);
    }

    // Behind origin.
    if (su.released === d.target) {
      releaseHold();
      return { action: "none", note: `update to ${short(d.target)} released by the owner; running the current code` };
    }
    if (pendingRetry(su.failed) && su.failed.target === d.target) {
      // It failed for an outside reason. Until its retry is due, launch on the rolled-back code, which the rollback
      // proved works. Once it's due, the usual path below tries it again, and keeps the record for its attempt count.
      const f = su.failed;
      const due = Date.parse(f.retryAt ?? "");
      if (Number.isFinite(due) && io.now() < due) {
        releaseHold();
        return { action: "none", note: retryNote(f) };
      }
      // Due. While an outside check it failed on still fails, another try could only fail the same way: put it off by
      // the current backoff step without spending the attempt, and launch on the rolled-back code meanwhile (#105).
      const waiting = await stillFailing(f);
      if (waiting?.length) {
        f.retryAt = new Date(io.now() + backoffAfter(f.attempts ?? 1)).toISOString();
        releaseHold();
        io.log(`self-update: retry of ${short(f.target)} put off to ${utc(f.retryAt)}: ${waiting.join(", ")} still failing (attempt ${(f.attempts ?? 1) + 1} of ${MAX_TRANSIENT_ATTEMPTS} not spent); launches continue on ${short(f.from)}`);
        return { action: "none", note: `${retryNote(f)} (put off: ${waiting.join(", ")} still failing)` };
      }
    } else if (su.failed?.target === d.target) {
      const f = su.failed;
      if (recheckable(f) && io.now() >= recheckAt(f) && (await stillFailing(f))?.length === 0) {
        // The outside checks it failed on pass again: try once more, as a fresh attempt with the usual retries (#105).
        // The record stays until the update replaces it, so a tick that waits for idle, memory or a clean checkout
        // below checks again next time rather than starting the update on a stale reading.
        io.log(`self-update: ${passAgain(outsideChecksIn(f.reason))}; trying ${short(f.target)} once more after ${f.attempts} failures in a row for that outside reason`);
      } else {
        // Not retried: the same sha would fail the same way. A newer sha, a manual pull or --clear ends this.
        if (su.target !== d.target) Object.assign(su, { target: d.target, since: f.at });
        return { action: "hold", decision: failedDecision(f) };
      }
    } else delete su.failed;
    delete su.released;
    if (d.dirty) return skip("dirty", `live checkout has uncommitted changes; update to ${short(d.target)} skipped`, d.target);
    delete su.skipped;
    if (su.target !== d.target) {
      Object.assign(su, { target: d.target, since: at() });
      io.log(`self-update: origin/${d.defaultBranch} is at ${short(d.target)}, the live checkout at ${short(d.head)}; holding launches until no jobs are active`);
    }
    const active = io.activeJobs();
    if (active > 0) return { action: "hold", decision: `holding launches to update to ${short(d.target)} (waiting for ${active} active job(s) to finish)` };
    const mem = io.freeMemMb();
    if (mem < cfg.minFreeMemMb) return { action: "hold", decision: `holding launches to update to ${short(d.target)} (waiting for free memory: ${mem} MB < ${cfg.minFreeMemMb})` };
    // The owner may have released this sha after this tick loaded the state (a `--clear` from code that doesn't take
    // the tick lock, or one that took it over as stale): theirs wins, and the tick's save keeps it.
    if (io.releasedOnDisk() === d.target) {
      su.released = d.target;
      releaseHold();
      io.log(`self-update: ${short(d.target)} was released by the owner while this tick ran; not updating`);
      return { action: "none", note: `update to ${short(d.target)} released by the owner; running the current code` };
    }
    return await update(su, d.head, d.target, io, at);
  } catch (e) {
    const msg = clean((e as Error).message, 200);
    io.log(`self-update check failed: ${msg}`);
    // Something unexpected (git broken, no origin): keep an existing hold rather than launch half-checked.
    if (su.target) return { action: "hold", decision: `holding launches to update to ${short(su.target)} (the last check failed: ${msg})` };
    if (su.updating) return { action: "hold", decision: `holding launches until the interrupted update to ${short(su.updating.to)} is recovered (the last check failed: ${msg})` };
    return { action: "none", note: `self-update check failed: ${msg}` };
  }
}

/** Fast-forward to `target`, verify, and either keep it or roll back to `from` (see rollback for what it won't reset). */
async function update(su: SelfUpdateState, from: string, target: string, io: SelfUpdateIO, at: () => string): Promise<SelfUpdateOutcome> {
  su.updating = { from, to: target, at: at() };
  io.persist(su);
  const deadline = io.now() + UPDATE_BUDGET_MS;
  const limit = (cap: number) => Math.max(1000, Math.min(cap, deadline - io.now()));
  let lockChanged = false;
  try {
    const m = await io.git(["merge", "--ff-only", "--quiet", target], MERGE_MS);
    if (m.code !== 0) throw new StepFailed("merge", failure(m));
    lockChanged = (await io.git(["diff", "--quiet", from, target, "--", "bun.lock"], GIT_MS)).code !== 0;
    for (const s of steps(io.bun)) {
      if (s.name === "bun install" && !lockChanged) continue;
      if (deadline - io.now() <= 0) throw new StepFailed(s.name, "out of time for the update", transientReason(s.name, "out of time"));
      const r = await io.exec(s.cmd, limit(s.capMs));
      if (r.code !== 0) throw new StepFailed(s.name, failure(r), transientReason(s.name, r));
    }
  } catch (e) {
    const step = e instanceof StepFailed ? e.step : "merge";
    const detail = e instanceof StepFailed ? e.detail : clean((e as Error).message);
    const reason = e instanceof StepFailed ? e.reason : null;
    const rollbackError = await rollback(from, target, lockChanged, io);
    delete su.updating;
    // A rollback that didn't complete is never retried: nothing about the checkout counts as checked any more.
    const attempts = (pendingRetry(su.failed) && su.failed.target === target ? (su.failed.attempts ?? 1) : 0) + 1;
    if (reason && !rollbackError && attempts < MAX_TRANSIENT_ATTEMPTS) {
      const retryAt = new Date(io.now() + backoffAfter(attempts)).toISOString();
      su.failed = { target, from, step, at: at(), detail, transient: true, reason, attempts, retryAt };
      delete su.target;
      delete su.since;
      // Saved now, like `updating` was: a tick killed before its own save would otherwise leave `updating` behind,
      // and the next tick would record an interrupted update that holds launches instead of this retry. If it can't be
      // saved, disk still says an update is in progress: launch nothing this tick, as before this retry existed.
      try {
        io.persist(su);
      } catch (e) {
        const msg = clean((e as Error).message, 200);
        io.log(`self-update to ${short(target)} failed at ${step} (${reason}) and was rolled back to ${short(from)}, but its retry record couldn't be saved (${msg}); launches held this tick`);
        return { action: "hold", decision: `holding launches this tick: self-update to ${short(target)} failed at ${step} and was rolled back to ${short(from)}, but its retry record couldn't be saved (${msg})` };
      }
      io.log(`self-update to ${short(target)} failed at ${step} for an outside reason (${reason}); rolled back to ${short(from)}; retrying at ${utc(retryAt)}; launches continue. ${detail}`);
      return { action: "none", note: retryNote(su.failed) };
    }
    const exhausted = !!reason && !rollbackError;
    su.failed = {
      target, from, step, at: at(),
      detail: exhausted ? `failed ${attempts} times in a row for an outside reason (${reason}); the last: ${detail}` : detail,
      ...(exhausted ? { reason, attempts } : {}),
      ...(rollbackError ? { rollbackError } : {}),
    };
    io.persist(su);
    io.log(`self-update to ${short(target)} failed at ${step}; ${rollbackError ? `ROLLBACK FAILED (${rollbackError})` : `rolled back to ${short(from)}`}; launches held. ${detail}`);
    return { action: "hold", decision: failedDecision(su.failed) };
  }
  for (const k of ["updating", "target", "since", "skipped", "failed"] as const) delete su[k];
  su.last = { from, to: target, at: at() };
  io.log(`self-updated ${short(from)}..${short(target)}`);
  return { action: "updated", from, to: target, decision: `self-updated ${short(from)}..${short(target)}; the next tick runs the new code` };
}

/**
 * Back to `from` after a failed or interrupted update to `to`, never over the owner's work. The verify window is
 * long (UPDATE_BUDGET_MS), and the owner may edit or commit in the live checkout meanwhile, so the tree being clean
 * before the merge proves nothing now:
 *  - HEAD anywhere but `from` or `to` (a commit, a branch switch): not reset;
 *  - uncommitted changes (edits, deletions, staged or not) to a file that differs between `from` and `to`: not reset.
 *    With HEAD still at `from` they may also be the update's own files, left by a merge that stopped part-way;
 *  - HEAD at `to` with anything staged: not reset (`reset --keep` resets every index entry, so staged content
 *    that differs from the working tree would be lost);
 *  - HEAD at `to` otherwise: `git reset --keep`, which keeps uncommitted edits to the other files, and refuses on
 *    its own when it can't (an untracked file in the way).
 * Returns why the checkout wasn't (fully) rolled back, if it wasn't; that holds launches until `--clear`.
 */
async function rollback(from: string, to: string, lockChanged: boolean, io: SelfUpdateIO): Promise<string | undefined> {
  const head = (await io.git(["rev-parse", "--verify", "HEAD^{commit}"], GIT_MS)).stdout.trim();
  if (head !== from && head !== to) {
    const branch = (await io.git(["symbolic-ref", "--short", "-q", "HEAD"], GIT_MS)).stdout.trim();
    return `HEAD is at ${head ? short(head) : "?"}${branch ? ` on ${branch}` : ""}, neither ${short(from)} nor ${short(to)}, so it wasn't reset`;
  }
  const paths = async (...revs: string[]) => {
    const r = await io.git(["diff", "--name-only", "--no-renames", "-z", ...revs], GIT_MS);
    if (r.code !== 0) throw new Error(failure(r));
    return r.stdout.split("\0").filter(Boolean);
  };
  let dirty: string[], staged: string[], updated: Set<string>;
  try {
    updated = new Set(await paths(from, to));
    dirty = await paths("HEAD");
    staged = head === to ? await paths("--cached", "HEAD") : [];
  } catch (e) {
    return `HEAD is at ${short(head)} and wasn't reset: couldn't list its uncommitted changes (${(e as Error).message})`;
  }
  const list = (ps: string[]) => clean(`${ps.slice(0, 3).join(", ")}${ps.length > 3 ? ` and ${ps.length - 3} more` : ""}`, 160);
  const held = dirty.filter((p) => updated.has(p));
  const why = held.length ? `uncommitted changes to ${list(held)}, which the update changed` : staged.length ? `staged changes to ${list(staged)}` : "";
  if (why) {
    const msg = `HEAD is at ${short(head)} and wasn't reset: ${why}`;
    // Still at `from` with its own bun.lock (the tick died after its reset): its packages still need putting back.
    const fix = head === from && lockChanged && !dirty.includes("bun.lock") ? await reinstall(io) : undefined;
    return fix ? `${msg}; ${fix}` : msg;
  }
  if (head === to) {
    const r = await io.git(["reset", "--keep", "--quiet", from], MERGE_MS);
    if (r.code !== 0) return `HEAD is at ${short(to)} and wasn't reset: git reset --keep ${short(from)} refused (${failure(r)})`;
  }
  // node_modules may be from the new bun.lock (installed, or the tick died mid-install): put the old one's back.
  return lockChanged ? await reinstall(io) : undefined;
}

async function reinstall(io: SelfUpdateIO): Promise<string | undefined> {
  const i = await io.exec(steps(io.bun)[0].cmd, 4 * 60_000);
  return i.code === 0 ? undefined : `bun install of the old bun.lock failed: ${failure(i)}`;
}

/**
 * A tick died mid-update (agent-pump.service's timeout, a reboot): its verification never finished, so treat it as
 * failed. Roll back by the same rule as a failed update: never over a commit or uncommitted edits.
 */
async function recoverInterrupted(su: SelfUpdateState, io: SelfUpdateIO, at: () => string): Promise<SelfUpdateOutcome | null> {
  const { from, to } = su.updating!;
  // node_modules may be from either lockfile: the tick may have died mid-install, or mid-rollback after the reset.
  const lockChanged = (await io.git(["diff", "--quiet", from, to, "--", "bun.lock"], GIT_MS)).code !== 0;
  const rollbackError = await rollback(from, to, lockChanged, io);
  delete su.updating;
  su.failed = { target: to, from, step: "interrupted", at: at(), detail: "the tick running the update stopped before it finished", ...(rollbackError ? { rollbackError } : {}) };
  Object.assign(su, { target: to, since: su.since ?? su.failed.at });
  io.log(`self-update to ${short(to)} was interrupted; ${rollbackError ? `ROLLBACK FAILED (${rollbackError})` : `rolled back to ${short(from)}`}; launches held`);
  return { action: "hold", decision: failedDecision(su.failed) };
}

/**
 * Of a self-update record, the part that still needs the owner once `selfUpdate` is off: an update that was interrupted
 * (the checkout may be half-updated, or hold node_modules from the other bun.lock), or a failure whose rollback didn't
 * complete. Never its hold (`target`, `since`). Undefined when there's nothing of the kind.
 */
export function unrecovered(su: SelfUpdateState | undefined): SelfUpdateState | undefined {
  if (!su?.updating && !su?.failed?.rollbackError) return undefined;
  return { ...(su.updating ? { updating: su.updating } : {}), ...(su.failed?.rollbackError ? { failed: su.failed } : {}) };
}

/** What an unrecovered record (see unrecovered) says while `selfUpdate` is off, ending in what the owner should do. */
export function unrecoveredNote(su: SelfUpdateState, checkout = REPO_ROOT): string {
  const what = su.updating
    ? `an update to ${short(su.updating.to)} was interrupted (started ${utc(su.updating.at)}), so the checkout may be half-updated`
    : `the self-update to ${short(su.failed!.target)} failed at ${su.failed!.step}, and its rollback to ${short(su.failed!.from)} didn't complete: ${clean(su.failed!.rollbackError!, 160)}`;
  return `off, but ${what}; check ${checkout} and run \`agentctl self-update --clear\``;
}

/** While a recorded hold stands: the tick decision a dry run or `agentctl status` shows. Reads state only. */
export function recordedHold(cfg: Pick<Config, "selfUpdate">, su: SelfUpdateState | undefined): string | null {
  if (!cfg.selfUpdate) return null;
  if (!su?.target) {
    // A record kept while it was off (unrecovered): the next tick holds for it.
    if (su?.failed?.rollbackError) return failedDecision(su.failed);
    if (su?.updating) return `holding launches: self-update to ${short(su.updating.to)} was interrupted (held until you've checked the checkout and run \`agentctl self-update --clear\`)`;
    return null;
  }
  if (su.failed?.target === su.target && !pendingRetry(su.failed)) return failedDecision(su.failed);
  return `holding launches to update to ${short(su.target)} (since ${su.since?.slice(0, 16).replace("T", " ") ?? "?"} UTC)`;
}

/** One line for `agentctl doctor` and `agentctl status`: ok when off or up to date, warn while held or skipped, fail after a failed update that still holds. */
export function describeSelfUpdate(cfg: Pick<Config, "selfUpdate">, su: SelfUpdateState | undefined, checkout = REPO_ROOT): { status: "ok" | "warn" | "fail"; detail: string } {
  if (!cfg.selfUpdate) {
    // Never fail: nothing is held while it's off, and doctor runs as a self-update's own check.
    const left = unrecovered(su);
    if (left) return { status: "warn", detail: unrecoveredNote(left, checkout) };
    return { status: "ok", detail: "off (set \"selfUpdate\": true in ~/.agent-workflow/config.json to turn it on)" };
  }
  const when = utc;
  if (su?.updating && !su.target)
    return { status: "warn", detail: `an update to ${short(su.updating.to)} was interrupted (started ${when(su.updating.at)}) while selfUpdate was off; the next tick holds launches until you've checked the checkout and run \`agentctl self-update --clear\`` };
  if (su?.failed?.rollbackError && !su.target)
    return { status: "fail", detail: `${failedDecision(su.failed).replace(/^holding launches: /, "")}; ROLLBACK FAILED: ${su.failed.rollbackError}; launches held from the next tick` };
  if (su?.updating) return { status: "warn", detail: `updating to ${short(su.updating.to)} since ${when(su.updating.at)}; launches held` };
  if (su?.failed && su.target === su.failed.target && !pendingRetry(su.failed))
    return { status: "fail", detail: `${failedDecision(su.failed).replace(/^holding launches: /, "")}${su.failed.rollbackError ? `; ROLLBACK FAILED: ${su.failed.rollbackError}` : ""}; launches held since ${when(su.since)}` };
  if (su?.target) {
    // A due retry waits for idle like any update; say it's a retry, and which attempt.
    const retry = pendingRetry(su.failed) && su.failed.target === su.target ? `, attempt ${(su.failed.attempts ?? 1) + 1} of ${MAX_TRANSIENT_ATTEMPTS} after a failure for an outside reason` : "";
    return { status: "warn", detail: `holding launches to update to ${short(su.target)} since ${when(su.since)} (waiting for active jobs to finish${retry})` };
  }
  if (su?.skipped) return { status: "warn", detail: su.skipped.detail };
  if (pendingRetry(su?.failed)) return { status: "warn", detail: retryNote(su.failed) };
  if (su?.fetchError) return { status: "warn", detail: `git fetch failing since ${when(su.fetchError.since)}: ${su.fetchError.message}` };
  if (su?.released) return { status: "warn", detail: `update to ${short(su.released)} released with --clear; running the current code until a newer commit lands` };
  const last = su?.last ? `; last update ${short(su.last.from)}..${short(su.last.to)} at ${when(su.last.at)}` : "";
  return { status: "ok", detail: su?.checkedAt ? `on; up to date as of ${when(su.checkedAt)}${last}` : "on; not checked yet (the next tick does)" };
}

/**
 * `agentctl self-update --clear`: release the hold so launches go on with the current code. Returns what it did. With
 * `selfUpdate` off (`on` false) nothing holds launches: it empties the record, which then holds at most what still
 * needed the owner (unrecovered); the caller drops the empty record.
 */
export function clearHold(su: SelfUpdateState | undefined, on = true, now = Date.now()): string {
  // An `updating` this young may belong to a tick still verifying it (one run by hand isn't stopped at 15 min, so its
  // tick lock can be taken over as stale): never erase that tick's only record of unfinished work.
  if (su?.updating && !su.target && now - Date.parse(su.updating.at) < LIVE_UPDATE_MS)
    return `an update to ${short(su.updating.to)} started at ${utc(su.updating.at)} may still be running; try again after ${utc(new Date(Date.parse(su.updating.at) + LIVE_UPDATE_MS).toISOString())}`;
  if (!on) {
    const left = unrecovered(su);
    for (const k of Object.keys(su ?? {}) as (keyof SelfUpdateState)[]) delete su![k];
    if (!left) return "nothing to clear: selfUpdate is off, so no self-update holds launches";
    const what = left.updating ? `the interrupted update to ${short(left.updating.to)}` : `the failed rollback of the update to ${short(left.failed!.target)}`;
    return `removed the record of ${what}; selfUpdate is off, so nothing is held or retried. Check that checkout before relying on it`;
  }
  // A retry pending, or an exhausted hold whose recheck passed but whose update a dirty checkout skipped: launches
  // already go on, and the record would still be tried later.
  if (!su?.target && su?.failed && (pendingRetry(su.failed) || recheckable(su.failed))) {
    // Launches already go on; the owner doesn't want this sha tried again.
    const t = su.failed.target;
    su.released = t;
    delete su.failed;
    return `released: ${short(t)} won't be retried; launches continue on the code the checkout holds now, and a newer commit on origin will be installed`;
  }
  if (!su?.target) {
    // A record kept while it was off (unrecovered), not yet turned into a hold by a tick since it's back on.
    const left = unrecovered(su);
    if (!left) return "nothing to clear: no self-update is holding launches";
    delete su!.updating;
    delete su!.failed;
    return `removed the record of ${left.updating ? `the interrupted update to ${short(left.updating.to)}` : `the failed rollback of the update to ${short(left.failed!.target)}`}; the next tick checks the checkout as usual. Check that checkout before relying on it`;
  }
  if (su.updating) return `an update to ${short(su.updating.to)} is running right now; try again after it finishes`;
  const t = su.target;
  const unresolved = su.failed?.rollbackError;
  su.released = t;
  delete su.target;
  delete su.since;
  // The owner has looked at the checkout: from here, what's in it is theirs, and the next tick checks it as usual.
  // A failure retried later is dropped too: the owner doesn't want its sha tried again.
  if (unresolved || pendingRetry(su.failed)) delete su.failed;
  return `released: launches continue on the code the checkout holds now; ${short(t)} won't be installed, a newer commit on origin will${unresolved ? ". The rollback had failed, so check that checkout before relying on it" : ""}`;
}

/**
 * The longest an update can still be running after it recorded `updating`: its time budget, a rollback's reinstall
 * (4 min) and some slack. Before that, `--clear` leaves a targetless `updating` alone.
 */
export const LIVE_UPDATE_MS = UPDATE_BUDGET_MS + 9 * 60_000;

/** How long `agentctl self-update --clear` waits for a running tick to let go of the tick lock. */
export const CLEAR_WAIT_MS = 30_000;

/**
 * `agentctl self-update --clear`, under the tick lock: a tick that loaded the state before the release would otherwise
 * decide (and update, and save) from its stale copy. When a tick still holds the lock after `waitMs`, changes nothing.
 */
export async function clearSelfUpdate(cfg: Pick<Config, "selfUpdate">, waitMs = CLEAR_WAIT_MS): Promise<{ ok: boolean; message: string }> {
  const r = await withTickLock(() => {
    let msg = "";
    updateState((s) => {
      msg = clearHold(s.selfUpdate, !!cfg.selfUpdate);
      if (s.selfUpdate && !Object.keys(s.selfUpdate).length) delete s.selfUpdate;
    });
    return msg;
  }, waitMs);
  return r.ran ? { ok: true, message: r.value } : { ok: false, message: "a tick is running right now; try again in a minute (nothing was changed)" };
}

/**
 * The real IO, for the checkout at `root`. `persist` comes from the tick, which owns state.json's write: it saves
 * the tick's copy of the state at once and keeps the tick's own later save from undoing it. `outsideFailing` comes
 * from the tick too (doctor's predicates over its state and quota reader); without it, it can't tell.
 */
export function realSelfUpdateIO(
  persist: (su: SelfUpdateState) => void,
  root = REPO_ROOT,
  outsideFailing: SelfUpdateIO["outsideFailing"] = async () => {
    throw new Error("outside checks not wired in");
  },
): SelfUpdateIO {
  const spawn = async (cmd: string[], timeoutMs: number): Promise<Result> => {
    const p = Bun.spawn(cmd, { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    // Not GNU timeout: `agentctl heavy` runs its own, which leaves the outer one's process group, so killing that
    // group would leave the step running past its limit. Kill the whole tree instead, then make sure.
    let timedOut = false;
    let hard: ReturnType<typeof setTimeout> | undefined;
    const soft = setTimeout(() => {
      timedOut = true;
      killTree(p.pid, "SIGTERM");
      hard = setTimeout(() => killTree(p.pid, "SIGKILL"), 10_000);
    }, timeoutMs);
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const code = await p.exited;
    clearTimeout(soft);
    clearTimeout(hard);
    return { code: timedOut ? 124 : code, stdout, stderr };
  };
  return {
    git: (args, ms) => spawn(["git", ...args], ms),
    exec: spawn,
    activeJobs: () => listJobs().filter((j) => ACTIVE.includes(j.status)).length,
    paused: () => existsSync(PATHS.paused),
    freeMemMb: memAvailableMb,
    persist,
    log,
    now: () => Date.now(),
    bun: process.execPath,
    outsideFailing,
    releasedOnDisk: () => loadState().selfUpdate?.released,
  };
}
