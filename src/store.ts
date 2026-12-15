import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_HOME, PATHS } from "./config";
import type { ClaudeLoginState } from "./claudelogin";
import type { QuotaState } from "./quota";
import type { LiveCheckoutState } from "./livecheckout";
import type { SelfUpdateState } from "./selfupdate";
import type { T3PruneState } from "./t3prune";
import type { T3ScheduleState } from "./t3schedules";

export type JobMode = "task" | "plan" | "implement";
export type JobStatus = "launched" | "running" | "done" | "failed" | "blocked" | "stalled";
export const ACTIVE: JobStatus[] = ["launched", "running"];
export const FAILED: JobStatus[] = ["failed", "stalled"];

export type Job = {
  id: string;
  mode: JobMode;
  repo: string;
  issue?: number;
  title?: string; // issue title at launch, used for the worker thread's name
  defaultBranch: string;
  status: JobStatus;
  attempt: number;
  quotaState: QuotaState;
  teamAllowed: boolean;
  codexReview: boolean;
  createdAt: string;
  startedAt?: string;
  heartbeatAt?: string;
  councilUntil?: string; // set by council-check: stall detection counts staleMinutes from this, not from the last heartbeat
  finishedAt?: string;
  summary?: string;
  filedIssue?: number;
  filedIssues?: number[]; // when a plan job filed more than one
  notes: string[];
  /**
   * Its launch failed before any T3 thread could start (GitHub labels, or a webhook that refused the POST): not an
   * attempt (see failedAttempts).
   */
  launchFailed?: boolean;
  /**
   * With launchFailed: the GitHub label step the launch failed on, the repo's label setup or the issue's agent:working
   * edit. Absent when the webhook refused it, and on records from before this field. The launch-failing fault reads it.
   */
  labelStepFailed?: "setup" | "edit";
  /**
   * Saved before the launch's agent:working edit and removed once that succeeded or failed, so a record that still has
   * it (an edit under way, or a pump that died in it) says nothing about labels to the launch-failing fault.
   */
  labelsPending?: boolean;
  workspace?: { path: string; branch: string | null; base: string };
  /**
   * The T3 worktree its worker's thread runs in, recorded by `job brief` when the worker's cwd is inside
   * `<t3Home>/worktrees/` (src/t3worktrees.ts linkedT3Worktree). Lets the T3 worktree prune remove it once the thread
   * is settled and the job finished a day ago.
   */
  t3Worktree?: string;
};

export type RepoState = {
  lastPlannedAt?: string;
  lastPlanIssue?: number;
  cooldownUntil?: string;
  /** LABELS_VERSION last created in this repo. */
  labelsVersion?: number;
  /** Last result of syncing the owner's checkout in grindDir with origin. */
  localSync?: { status: string; detail: string; at: string };
};

export type RepoInfo = {
  slug: string;
  localPath: string;
  defaultBranch: string;
  hasWorkflows: boolean;
  pushedAt: string;
  eligible: boolean;
  reason?: string;
  /**
   * Set while `gh repo view` keeps failing for this repo (src/repos.ts discoverRepos): the ISO time of the first failure
   * in the current streak, kept across scans and cleared by a successful view. The rest of the entry is then the last
   * good one (or the ineligible placeholder, if the repo was never viewed successfully).
   */
  lookupFailedSince?: string;
  /** The last failed `gh repo view`'s error (its first line, credentials redacted), while `lookupFailedSince` is set. */
  lookupError?: string;
  /**
   * When the scan whose successful `gh repo view` this entry's GitHub fields come from started (ISO). Kept along with
   * the entry while later views fail; absent on entries that never reached a successful view.
   */
  viewedAt?: string;
};

export type State = {
  repos: Record<string, RepoState>;
  plansByDay: Record<string, number>;
  repoCache?: { at: string; repos: RepoInfo[] };
  /** updatedAt of each open agent:decision issue when the pump last checked it for an owner answer. An entry whose issue left
   *  the open list gets one more look, for an answer given while closing it, and then goes. */
  decisionSeen?: Record<string, string>;
  /** agent:decision issues, open or just closed, whose owner answer failed to record, keyed "owner/repo#n" (src/faults.ts trackDecisionFailure).
   *  Retried every DECISION_RETRY_MINUTES; an entry goes once the answer records, or the issue is gone or closed with nothing left to record. */
  decisionFailures?: Record<string, DecisionFailure>;
  /** The worker webhook's last run of failed launches; cleared by the next successful launch. */
  webhookError?: WebhookError;
  /** When the quota feed started reading `unknown` (src/faults.ts trackQuotaUnknown); cleared by the next good reading. */
  quotaUnknownSince?: string;
  /** When this machine's Claude sign-in ends, as the pump's last pass read it (src/claudelogin.ts trackClaudeLogin). */
  claudeLogin?: ClaudeLoginState;
  /** What is wrong with T3's copies of the pipeline's schedules, as the pump's last pass read them (src/t3schedules.ts). */
  t3Schedules?: T3ScheduleState;
  /** Job worktrees the pump's sweep couldn't delete (src/workspace.ts sweepWorktrees); an entry goes once its path is gone. */
  stuckWorktrees?: StuckWorktree[];
  /** The live checkout's self-update (src/selfupdate.ts): a hold on launches, the last failure or skip. Only with `selfUpdate` on. */
  selfUpdate?: SelfUpdateState;
  /** How far the live checkout is behind its origin's default branch (src/livecheckout.ts). Only with `selfUpdate` off. */
  liveCheckout?: LiveCheckoutState;
  /** When the pump's last pass started, whatever came of it (src/pump.ts trackPass). Never written by a dry run. */
  lastPassAt?: string;
  /** When the pump last came back after being down, e.g. the machine was off or asleep: the first pass after the gap. */
  pumpResumedAt?: string;
  /** The pump's run of tick passes that threw (src/faults.ts trackTickFailure); cleared by the next pass that completes. */
  tickFailure?: TickFailure;
  /** Repos whose umbrella or Roadmap check keeps failing (src/faults.ts trackUpkeep), per check and then per repo slug. */
  upkeepFailures?: Partial<Record<UpkeepCheck, Record<string, UpkeepFailure>>>;
  /** The pump's automatic T3 worktree prune (src/t3prune.ts): when it last ran, and its runs of the last 7 days. */
  t3Prune?: T3PruneState;
  /** How the workers' Codex reviews (`agentctl review`, src/helpers.ts) have gone: the last success, and the current run of
   *  failures (src/faults.ts trackCodexReview). Written by workers, never by the pump. */
  codexReview?: CodexReviewState;
  /** When the daily digest last ran (src/digest.ts runDigest), for its next window and the digest-overdue fault. */
  digest?: DigestState;
};

export type DigestState = {
  /** When the last default `agentctl digest` started: the next one covers the time since then. */
  lastAt?: string;
  /** With no digest on record: when the pump first found none (src/faults.ts trackDigest). The next digest drops it. */
  trackedSince?: string;
};

export type CodexReviewState = {
  /** When a Codex review last finished with exit 0. */
  lastOkAt?: string;
  /** The current run of failed reviews; cleared by the next one that succeeds. */
  failure?: CodexReviewFailure;
};

/** Consecutive Codex reviews that exited non-zero, e.g. CLIProxyAPI down, a retired model, or an expired Codex login. */
export type CodexReviewFailure = {
  /** When the first of these failures happened; kept while they continue. */
  since: string;
  lastAt: string;
  count: number;
  /** The last one's exit code (124: it timed out). */
  exit: number;
  /** Whether the last one went through CLIProxyAPI. */
  viaProxy: boolean;
  /** One line of what Codex printed, URLs and the proxy key removed, at most TICK_ERROR_MAX chars. */
  error: string;
};

/** Consecutive tick passes that threw, e.g. on a GitHub rate limit or an expired `gh` login. */
export type TickFailure = {
  /** When the first of these failures happened; kept while they continue. */
  since: string;
  lastAt: string;
  count: number;
  /** The last error's first line, URLs stripped, at most TICK_ERROR_MAX chars. */
  error: string;
};

/** The GitHub upkeep the pump does on every pass: each repo's umbrella PR and stacked issues, and its vision's Roadmap. */
export type UpkeepCheck = "umbrella" | "roadmap";

/** One repo's consecutive failures of one upkeep check; cleared by a pass in which the check works for the repo. */
export type UpkeepFailure = {
  /** When the first of these failures happened; kept while they continue. */
  since: string;
  lastAt: string;
  count: number;
  /** The last error's first line, URLs and credentials removed, at most TICK_ERROR_MAX chars. */
  error: string;
};

/** An owner answer on a decision issue that the pump couldn't record: the issue couldn't be read, or `decide` threw. */
export type DecisionFailure = {
  /** When the first of these failures happened; kept while they continue. */
  since: string;
  /** While the last attempts failed because GitHub doesn't show the repo (deleted, or no access): when that began. */
  repoGoneSince?: string;
  /** The last attempt; the next comes DECISION_RETRY_MINUTES after it. */
  lastAt: string;
  count: number;
  /** The last error's first line, URLs stripped, at most TICK_ERROR_MAX chars. */
  error: string;
};

/** A finished job's worktree directory that couldn't be deleted, e.g. because a container left root-owned files in it. */
export type StuckWorktree = {
  path: string;
  jobId: string;
  /** The error code (EACCES), or a short message without paths when there is none. */
  error: string;
  /** When the sweep first failed on this path; kept while it stays stuck. */
  since: string;
};

/** Consecutive launches the worker webhook refused. Holds a hash of the URL, never the URL itself. */
export type WebhookError = {
  urlHash: string;
  /** HTTP status, or null for a network error or timeout. */
  status: number | null;
  message: string;
  since: string;
  lastAt: string;
  count: number;
};

export const JOB_ID_RE = /^[a-z0-9][a-z0-9-]{5,100}$/;

export function ensureDirs() {
  for (const d of [AGENT_HOME, PATHS.jobs, PATHS.repos, PATHS.worktrees, PATHS.logs, PATHS.secrets]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(path: string, data: unknown) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, path);
}

export function jobPath(id: string): string {
  if (!JOB_ID_RE.test(id)) throw new Error(`invalid job id: ${JSON.stringify(id)}`);
  return join(PATHS.jobs, `${id}.json`);
}

export function loadJob(id: string): Job | null {
  const p = jobPath(id);
  return existsSync(p) ? readJson<Job | null>(p, null) : null;
}

/** Create a job record. Every later change goes through updateJob, so a concurrent writer's change isn't lost. */
export function saveJob(job: Job) {
  writeJson(jobPath(job.id), job);
}

/**
 * The per-job lock that updateJob holds. It sits next to the record but doesn't end in .json, so listJobs,
 * listJobsStrict and the record prune don't read it (or its `.recover` sibling) as a record.
 */
export const jobLockPath = (id: string) => recordLockPath(jobPath(id));
const recordLockPath = (record: string) => `${record.replace(/\.json$/, "")}.lock`;

/**
 * Change a job record without losing a concurrent writer's change (a worker's heartbeat, its finish, the pump's reaper):
 * under the job's own short lock, re-read it, apply `mutate` and write it atomically. Decide on the fresh record inside
 * `mutate`, e.g. whether the job is still running: return false to write nothing. A missing record yields null and
 * writes nothing. Keep network I/O out of `mutate`, and reset anything it records first: it runs again on a fresh copy
 * if this process stalled past the stale limit and lost the lock (see lockedUpdate). Returns the fresh record, changed
 * or not.
 */
export function updateJob(id: string, mutate: (job: Job) => boolean | void): Job | null {
  const path = jobPath(id);
  if (!existsSync(path)) return null;
  return lockedUpdate<Job | null>(path, jobLockPath(id), () => loadJob(id), (job) => (job ? mutate(job) : false));
}

/**
 * Like listJobs, but throws when a job file exists and can't be read or parsed, instead of leaving it out: for callers
 * that must not decide on an incomplete list (the T3 worktree prune's job rule). A file gone meanwhile is left out.
 */
export function listJobsStrict(): Job[] {
  if (!existsSync(PATHS.jobs)) return [];
  const out: Job[] = [];
  for (const f of readdirSync(PATHS.jobs).filter((f) => f.endsWith(".json"))) {
    let text: string;
    try {
      text = readFileSync(join(PATHS.jobs, f), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`job record ${f} can't be read: ${(e as Error).message}`);
    }
    let job: unknown;
    try {
      job = JSON.parse(text);
    } catch (e) {
      throw new Error(`job record ${f} isn't valid JSON: ${(e as Error).message}`);
    }
    if (!job || typeof job !== "object" || Array.isArray(job) || typeof (job as Job).id !== "string") throw new Error(`job record ${f} isn't a job`);
    out.push(job as Job);
  }
  return out;
}

export function listJobs(): Job[] {
  if (!existsSync(PATHS.jobs)) return [];
  return readdirSync(PATHS.jobs)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson<Job | null>(join(PATHS.jobs, f), null))
    .filter((j): j is Job => j !== null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** state.json as stored, or an empty state when it's missing or (unless `strict`) unreadable. Strict: an existing file that can't be read or parsed throws. */
export function loadState(strict = false): State {
  let s: State;
  if (strict && existsSync(PATHS.state)) {
    const raw = JSON.parse(readFileSync(PATHS.state, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("state.json isn't a JSON object");
    s = raw as State;
  } else s = readJson<State>(PATHS.state, { repos: {}, plansByDay: {} });
  s.repos ??= {};
  s.plansByDay ??= {};
  return s;
}

/**
 * Overwrite state.json with `s`, without the lock. Only for seeding a scratch state folder in tests: a write made while
 * `s` was loaded would be lost. Code that changes the state uses updateState, editState or commitState.
 */
export function saveState(s: State) {
  writeJson(PATHS.state, s);
}

/** A tick lock older than this was left by a crashed tick: ticks never take this long (agent-pump.service stops one at 15 min). */
export const TICK_LOCK_STALE_MS = 15 * 60_000;

/** The tick lock this process holds: its folder's identity when taken, so a release removes only that folder. */
let heldTickLock: string | null = null;
const lockIdentity = (path: string) => {
  const st = statSync(path);
  return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}`;
};

/**
 * Take the tick lock (PATHS.tickLock) without waiting: true when taken. A lock left by a crashed tick is taken over.
 * The pump's tick holds it for its whole run; `agentctl self-update --clear` takes it too (withTickLock), so its
 * release can't be undone by a tick that loaded the state before it.
 */
export function tryTickLock(): boolean {
  const take = () => {
    if (!tryMkdir(PATHS.tickLock)) return false;
    heldTickLock = lockIdentity(PATHS.tickLock);
    return true;
  };
  if (take()) return true;
  // Stale-lock recovery and every release go through the lock's recovery lock, and both remove only the folder they
  // just looked at. So a reclaimer can't remove a lock someone took after its age check, and a holder that overran
  // the stale limit can't remove the lock of whoever took over.
  let removed = false;
  underRecoverLock(PATHS.tickLock, () => {
    try {
      if (Date.now() - statSync(PATHS.tickLock).mtimeMs > TICK_LOCK_STALE_MS) {
        rmdirSync(PATHS.tickLock);
        removed = true;
      }
    } catch {} // gone already, or not removable: the caller tries again later
  });
  return removed && take();
}

/** Let go of the tick lock this process took, unless it was taken over meanwhile (then it's someone else's). */
export function releaseTickLock() {
  const mine = heldTickLock;
  heldTickLock = null;
  underRecoverLock(PATHS.tickLock, () => {
    let current: string | null = null;
    try {
      current = lockIdentity(PATHS.tickLock);
    } catch {} // already gone: taken over as stale and released
    if (current !== null && current === mine) rmdirSync(PATHS.tickLock);
  });
}

/**
 * Run `fn` holding the tick lock, waiting up to `waitMs` for a running tick to finish. Resolves to `{ ran: false }`,
 * without running `fn`, when the lock stayed taken, also when it was only taken after `waitMs` (a recovery lock left
 * by a crashed contender can make one try slow).
 */
export async function withTickLock<T>(fn: () => T | Promise<T>, waitMs = 30_000, pollMs = 500): Promise<{ ran: true; value: T } | { ran: false }> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const taken = tryTickLock();
    if (taken && Date.now() <= deadline) break;
    if (taken) releaseTickLock();
    if (Date.now() >= deadline) return { ran: false };
    await Bun.sleep(Math.max(1, Math.min(pollMs, deadline - Date.now())));
  }
  try {
    return { ran: true, value: await fn() };
  } finally {
    releaseTickLock();
  }
}

/**
 * A lock left this long belongs to a process that died holding it: holders only read and write one small JSON file
 * (state.json, decisions.json, a job record). Waiters take it over then, so the wait is bounded too.
 */
export const STATE_LOCK_STALE_MS = 30_000;

const lockOwnerPath = (lock: string) => join(lock, "owner");
const recoverLockPath = (lock: string) => `${lock}.recover`;

function tryMkdir(path: string): boolean {
  try {
    mkdirSync(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return false;
  }
}

/** True when `path` exists and is older (or, after a clock jump, newer) than the stale limit. */
function isStale(path: string): boolean {
  try {
    return Math.abs(Date.now() - statSync(path).mtimeMs) > STATE_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Run `fn` holding the recovery lock of `lock`, the only place `lock` is ever removed. So two waiters that saw the same
 * stale lock can't both remove it (the second would remove the first one's fresh lock), and a holder that overran the
 * stale limit can't remove the lock of whoever took over. Held for one stat and one removal; only a crash in between
 * leaves it behind.
 */
function underRecoverLock(lock: string, fn: () => void) {
  const recover = recoverLockPath(lock);
  while (!tryMkdir(recover)) {
    if (isStale(recover)) {
      try {
        rmdirSync(recover);
      } catch {}
    } else Bun.sleepSync(1);
  }
  try {
    fn();
  } finally {
    try {
      rmdirSync(recover);
    } catch {}
  }
}

/** Take the mkdir lock at `lock`, waiting for a holder and taking over a stale one. Returns this holder's token. */
function acquireLock(lock: string): string {
  const token = `${process.pid}-${randomUUID()}`;
  for (;;) {
    if (tryMkdir(lock)) {
      writeFileSync(lockOwnerPath(lock), token);
      return token;
    }
    // Check again under the recovery lock: another waiter may have replaced the stale lock with its own meanwhile.
    if (isStale(lock)) underRecoverLock(lock, () => isStale(lock) && rmSync(lock, { recursive: true, force: true }));
    else Bun.sleepSync(5);
  }
}

function ownsLock(lock: string, token: string): boolean {
  try {
    return readFileSync(lockOwnerPath(lock), "utf8") === token;
  } catch {
    return false;
  }
}

function releaseLock(lock: string, token: string) {
  // Ours unless we overran the stale limit and someone took it over; then it isn't ours to remove.
  underRecoverLock(lock, () => ownsLock(lock, token) && rmSync(lock, { recursive: true, force: true }));
}

/**
 * Change the JSON file at `path` without losing a concurrent writer's change: under the short mkdir lock at `lockPath`,
 * re-read it with `load`, apply `mutate` and write it atomically, only while the lock is still ours. Keep network I/O
 * out of `mutate`: other writers wait for it, and it runs again (on a fresh copy) if this process stalled past the
 * stale limit and lost the lock, since its copy may then be out of date. `mutate` returning false writes nothing.
 * Readers need no lock: the rename is atomic.
 */
function lockedUpdate<T>(path: string, lockPath: string, load: () => T, mutate: (v: T) => boolean | void): T {
  for (;;) {
    const token = acquireLock(lockPath);
    const tmp = `${path}.tmp-${process.pid}`;
    try {
      const v = load();
      if (mutate(v) === false) return v;
      writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n");
      // Under the recovery lock nobody can take the lock over, so the write lands only while it's still ours.
      let written = false;
      underRecoverLock(lockPath, () => {
        if (ownsLock(lockPath, token)) {
          renameSync(tmp, path);
          written = true;
        }
      });
      if (written) return v;
    } finally {
      rmSync(tmp, { force: true });
      releaseLock(lockPath, token);
    }
  }
}

/**
 * Delete the job record at `record` (a `<id>.json` file, in the jobs folder or a test's) under its per-job lock, and
 * only if `stillPrunable` says the record as it is now may go: a writer that changed it meanwhile wins. A lock left by
 * a crashed writer is taken over and released the usual way, so none is left behind. Returns whether it was deleted.
 */
export function removeJobRecord(record: string, stillPrunable: (job: unknown) => boolean): boolean {
  const lock = recordLockPath(record);
  const token = acquireLock(lock);
  try {
    let job: unknown;
    try {
      job = JSON.parse(readFileSync(record, "utf8"));
    } catch {
      return false;
    }
    if (!stillPrunable(job)) return false;
    let removed = false;
    underRecoverLock(lock, () => {
      if (ownsLock(lock, token)) {
        rmSync(record, { force: true });
        removed = true;
      }
    });
    return removed;
  } finally {
    releaseLock(lock, token);
  }
}

/** updateState for any JSON file: a missing or unreadable file starts over from a copy of `fallback`. See lockedUpdate. */
export function updateJson<T>(path: string, lockPath: string, fallback: T, mutate: (v: T) => void): T {
  return lockedUpdate(path, lockPath, () => readJson<T>(path, structuredClone(fallback)), (v) => void mutate(v));
}

/**
 * Change state.json without losing a concurrent writer's change: under a short lock, re-read it, apply `mutate` and
 * write it atomically. Keep network I/O out of `mutate`: other writers wait for it, and it runs again if this process
 * stalled past the stale limit and lost the lock, since its copy may then be out of date.
 */
export function updateState(mutate: (s: State) => void, opts: { refuseUnreadable?: boolean } = {}): State {
  // refuseUnreadable: a writer whose change is optional (a review's outcome) throws rather than replace a damaged state.json.
  return lockedUpdate(PATHS.state, PATHS.stateLock, () => loadState(opts.refuseUnreadable), (s) => void mutate(s));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Records whose fields only mean something together, so a changed one is written whole rather than merged field by
 * field: the repo list with the time it was scanned (`repoCache`), and one sync's status, detail and time (`localSync`).
 * Both carry their time in `at` (a scan's is when it started), and one another writer saved with a later `at`
 * meanwhile is kept: it is newer.
 */
const isWholeValue = (path: string[]) =>
  (path.length === 1 && path[0] === "repoCache") || (path.length === 3 && path[0] === "repos" && path[2] === "localSync");

/**
 * Copy into `target` only what changed from `base` to `current`, field by field (arrays count as one value). Fields
 * `current` didn't change keep whatever `target` holds, even where that differs from `base`. A record `current` added
 * is merged in field by field too, so one another writer added meanwhile under the same key keeps its other fields.
 * The records isWholeValue names are the exception: a changed one replaces `target`'s as one value, unless `target`'s
 * is newer. Of two repo scans, the kept one still takes the other's record of a failing `gh repo view` into account
 * (mergeLookupFailures).
 */
export function applyChanges(base: Record<string, unknown>, current: Record<string, unknown>, target: Record<string, unknown>, path: string[] = []) {
  for (const k of new Set([...Object.keys(base), ...Object.keys(current)])) {
    const b = base[k];
    const c = current[k];
    if (JSON.stringify(b) === JSON.stringify(c)) continue;
    if ((b === undefined || isRecord(b)) && isRecord(c) && !isWholeValue([...path, k])) {
      if (!isRecord(target[k])) target[k] = {};
      applyChanges(b ?? {}, c, target[k] as Record<string, unknown>, [...path, k]);
    } else if (c === undefined) delete target[k];
    else if (isWholeValue([...path, k]) && isNewer(target[k], c)) {
      if (path.length === 0 && k === "repoCache") mergeLookupFailures(target[k] as RepoCache, c as RepoCache);
    } else {
      const kept = target[k];
      target[k] = structuredClone(c);
      if (path.length === 0 && k === "repoCache" && isRecord(kept)) mergeLookupFailures(target[k] as RepoCache, kept as RepoCache);
    }
  }
}

type RepoCache = NonNullable<State["repoCache"]>;

/** The reasons an entry gets from a successful `gh repo view` (the rest come before the view, or from a failed one). */
const VIEWED_REASON = /^(?:archived|issues are disabled|permission .*)$/;
/**
 * Whether a repo scan's entry came from a successful `gh repo view` (src/repos.ts discoverRepos): in that scan, or kept
 * from an earlier one while the view fails (`lookupFailedSince`); the never-viewed placeholder and out-of-scope entries don't.
 */
export const viewedOk = (r: RepoInfo) => r.eligible || VIEWED_REASON.test(r.reason ?? "");

/**
 * Of two repo scans, `winner` (the later-started one) is saved whole, except for a repo whose `gh repo view` failed in
 * it, which is reconciled with the other scan's entry whichever was saved first:
 *  - its GitHub fields come from the freshest successful view of the two (the later `viewedAt`), so a fallback copied
 *    from an older list can't overwrite a view another scan just made;
 *  - its streak starts at the earliest failure either scan saw after that view: its recorded `lookupFailedSince`, or,
 *    when that predates the view (an earlier streak the view ended), the scan's own start, when it failed then;
 *    `winner`'s error is kept.
 */
function mergeLookupFailures(winner: RepoCache, loser: RepoCache) {
  if (!Array.isArray(winner?.repos) || !Array.isArray(loser?.repos) || typeof winner.at !== "string") return;
  const key = (r: RepoInfo) => `${String(r?.slug ?? "").toLowerCase()}\0${r?.localPath}`;
  const other = new Map(loser.repos.map((r) => [key(r), r]));
  winner.repos = winner.repos.map((r) => {
    const o = r.lookupFailedSince ? other.get(key(r)) : undefined;
    if (!o) return r;
    const fresher = viewedOk(o) && (o.viewedAt ?? "") > (r.viewedAt ?? "");
    const view = fresher ? o.viewedAt! : (r.viewedAt ?? "");
    // A scan whose view failed failed at its own start too: that counts when its recorded streak predates the view.
    const firstAfter = (since: string | undefined, at: unknown) =>
      !since ? undefined : since > view ? since : typeof at === "string" && at > view ? at : undefined;
    const starts = [firstAfter(r.lookupFailedSince, winner.at), firstAfter(o.lookupFailedSince, loser.at)].filter((t): t is string => !!t).sort();
    const data = fresher ? { ...structuredClone(o), localPath: r.localPath, hasWorkflows: r.hasWorkflows } : r;
    return { ...data, lookupFailedSince: starts[0] ?? winner.at, lookupError: r.lookupError };
  });
}

/** Whether `kept` is a record with a later `at` than `ours`. */
const isNewer = (kept: unknown, ours: unknown) =>
  isRecord(kept) && isRecord(ours) && typeof kept.at === "string" && typeof ours.at === "string" && kept.at > ours.at;

/** Save what a long-running reader (a pump tick) changed in its copy of the state since it loaded `base`, and nothing else. */
export function commitState(base: State, current: State): State {
  return updateState((s) => applyChanges(base as unknown as Record<string, unknown>, current as unknown as Record<string, unknown>, s as unknown as Record<string, unknown>));
}

/**
 * Change the state through a slow step (a repo scan, `gh` or git calls) without erasing what other writers save
 * meanwhile: load a copy, run `fn` on it **without** holding the lock, then save only what `fn` changed (commitState).
 * `fn` changing nothing writes nothing; `fn` throwing (or exiting) saves nothing. Returns what `fn` returned.
 */
export function editState<T>(fn: (s: State) => T): T {
  const current = loadState();
  const base = structuredClone(current);
  const result = fn(current);
  if (JSON.stringify(base) !== JSON.stringify(current)) commitState(base, current);
  return result;
}

export function repoState(s: State, slug: string): RepoState {
  return (s.repos[slug] ??= {});
}

export function slugify(text: string, max = 24): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

export function newJobId(mode: JobMode, repo: string, issue: number | undefined, now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13).toLowerCase();
  const name = slugify(repo.split("/")[1] ?? repo);
  const rand = Math.random().toString(36).slice(2, 6);
  return [stamp, mode, name, issue ? String(issue) : null, rand].filter(Boolean).join("-");
}

/**
 * A launch T3 accepted (or may have: the POST got no answer) whose worker never claimed it with `job brief`, which always
 * sets startedAt: the reaper stalled it after launchTimeoutMinutes. Its worker had seen only the job id, so it says
 * nothing about the job's issue or repo, only that T3 isn't starting workers (src/startstreak.ts).
 */
export const neverStarted = (j: Job): boolean => j.status === "stalled" && !j.startedAt && !j.launchFailed;

/**
 * A failed or stalled run on an issue, which counts toward maxAttempts. A launch that failed before a thread could start
 * (launchFailed), or whose worker never started (neverStarted), never ran, so it doesn't.
 */
export const countsAsAttempt = (j: Job): boolean => j.issue !== undefined && j.issue !== null && FAILED.includes(j.status) && !j.launchFailed && !neverStarted(j);

export function failedAttempts(jobs: Job[], repo: string, issue: number): number {
  return jobs.filter((j) => j.repo === repo && j.issue === issue && countsAsAttempt(j)).length;
}

export const webhookHash = (url: string) => createHash("sha256").update(url).digest("hex").slice(0, 12);

/** Record a launch the webhook refused. Failures against the same URL add up; a new URL starts over. */
export function recordWebhookFailure(state: State, url: string, status: number | null, message: string, now = new Date()) {
  const urlHash = webhookHash(url);
  const at = now.toISOString();
  const prev = state.webhookError?.urlHash === urlHash ? state.webhookError : undefined;
  state.webhookError = { urlHash, status, message, since: prev?.since ?? at, lastAt: at, count: (prev?.count ?? 0) + 1 };
}

/** The recorded webhook error, unless the webhook URL has changed since (the owner recreated it) or is missing. */
export function activeWebhookError(state: Pick<State, "webhookError">, url: string | null): WebhookError | null {
  const e = state.webhookError;
  return e && url && e.urlHash === webhookHash(url) ? e : null;
}

/** e.g. "HTTP 404 (hook_not_found) since 2026-12-01 06:00 UTC, 12 failed launch(es)". */
export function describeWebhookError(e: WebhookError): string {
  const what = e.status ? `HTTP ${e.status}${e.message ? ` (${e.message})` : ""}` : e.message || "no answer";
  return `${what} since ${e.since.slice(0, 16).replace("T", " ")} UTC, ${e.count} failed launch(es)`;
}

export const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);
