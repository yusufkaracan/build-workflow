// The pump's automatic T3 worktree prune: every T3_PRUNE_INTERVAL_HOURS, the tick runs the same inventory and prune
// as `agentctl t3-worktrees --prune` (src/t3worktrees.ts), with every one of its rules plus a 24h age floor, and
// records the run in state.t3Prune for the digest. On unless this machine's config sets `"t3WorktreePrune": false`.
import { readConfig, type Config } from "./config";
import { isExcluded } from "./decisions";
import { tickErrorText } from "./faults";
import { log } from "./sh";
import { loadState, updateState, type RepoInfo, type State } from "./store";
import { DOCTOR_GIT_TIMEOUT_MS, DOCTOR_SCAN_BUDGET_MS, inventoryT3Worktrees, pruneT3Worktrees, realT3WorktreeIO, type PruneOutcome, type T3Worktree, type T3WorktreeIO } from "./t3worktrees";

/** The automatic prune runs at most this often. */
export const T3_PRUNE_INTERVAL_HOURS = 6;
/** The automatic prune leaves a worktree younger than this, however removable; the manual command's floor stays 60 min. */
export const AUTO_MIN_AGE_HOURS = 24;
/** Runs older than this are dropped from state.t3Prune.runs. */
export const T3_PRUNE_KEEP_DAYS = 7;
/** Each `git worktree remove` may delete a big tree (node_modules), so removal gets longer than a scan's git call. */
export const PRUNE_GIT_TIMEOUT_MS = 60_000;
/**
 * No further worktree is started this long after removals began; the rest wait for the next run. With the scan's 30 s
 * and the last worktree's few git calls, a run stays well inside the tick's 15-minute limit (tick lock, systemd).
 */
export const PRUNE_BUDGET_MS = 5 * 60_000;
/**
 * The prune runs after the tick's passes (a self-update among them may take 11 minutes), and no later than this after
 * the tick started: it starts only with the scan's budget and a minute to spare before then, and starts no removal
 * after it. Its git calls stop T3_PRUNE_HARD_GRACE_MS later, inside the tick's 15 minutes (tick lock, systemd).
 */
export const T3_PRUNE_TICK_DEADLINE_MS = 12 * 60_000;
/** Below this much time before the tick deadline, a due run waits for the next tick (and isn't marked as run). */
export const T3_PRUNE_MIN_TIME_MS = DOCTOR_SCAN_BUDGET_MS + 60_000;
/**
 * Hard stop for the run's git calls, this long after its removal deadline: each call's timeout is cut to fit, so the
 * last worktree's branch cleanup can't run past it. Leaves a minute of the tick's 15 to record the run and unlock.
 */
export const T3_PRUNE_HARD_GRACE_MS = 2 * 60_000;

const HOUR = 3_600_000;

export type T3PruneRun = {
  at: string;
  /** Worktrees removed. */
  removed: number;
  /** Removable worktrees that weren't removed (git refused, or the re-check before removal skipped them). */
  failed: number;
  /** Worktrees still under `<t3Home>/worktrees/` after the run, as far as the scan got. */
  left: number;
  /** Why T3's thread state couldn't be read, when it couldn't: then nothing was removable. */
  unreadable?: string;
  /** Checkouts (or parts of one) the scan didn't get to, e.g. past its time budget. */
  scanErrors?: number;
  /** Removable worktrees left for the next run because the run's removal budget (PRUNE_BUDGET_MS) ran out. */
  deferred?: number;
  /** The run threw: its first line. */
  error?: string;
};

export type T3PruneState = {
  /** When the last run started; the next is due T3_PRUNE_INTERVAL_HOURS later. */
  lastRunAt?: string;
  /** The runs of the last T3_PRUNE_KEEP_DAYS days, oldest first. */
  runs?: T3PruneRun[];
};

/** Whether a run is due: never ran, an unreadable date, or the last one started T3_PRUNE_INTERVAL_HOURS or more ago. */
export function t3PruneDue(last: T3PruneState | undefined, now: number): boolean {
  const at = Date.parse(last?.lastRunAt ?? "");
  return Number.isNaN(at) || now - at >= T3_PRUNE_INTERVAL_HOURS * HOUR;
}

/** Add a finished run to state.t3Prune, dropping runs older than T3_PRUNE_KEEP_DAYS. Touches nothing else. */
export function recordT3PruneRun(state: Pick<State, "t3Prune">, run: T3PruneRun, now: number) {
  const cutoff = now - T3_PRUNE_KEEP_DAYS * 24 * HOUR;
  const runs = [...(state.t3Prune?.runs ?? []), run].filter((r) => Date.parse(r.at) >= cutoff);
  state.t3Prune = { ...state.t3Prune, runs };
}

/** What the automatic prune talks to. Tests swap these out (tests/t3worktrees.test.ts). */
export type T3PruneIO = {
  loadConfig: () => Pick<Config, "t3WorktreePrune" | "t3Home" | "exclude">;
  loadState: () => Pick<State, "t3Prune" | "repoCache">;
  /** The only way the run writes state: through store.updateState. */
  updateState: (mutate: (s: State) => void) => unknown;
  worktreeIO: (cfg: Pick<Config, "t3Home">, repos: RepoInfo[], gitTimeoutMs: number) => T3WorktreeIO;
  log: (msg: string) => void;
  now: () => number;
};

export const realT3PruneIO: T3PruneIO = {
  // Not loadConfig: the prune needs no repos folder or GitHub login, only the two keys it reads.
  loadConfig: () => readConfig(),
  loadState,
  updateState,
  worktreeIO: (cfg, repos, gitTimeoutMs) => realT3WorktreeIO(cfg, repos, gitTimeoutMs),
  log,
  now: () => Date.now(),
};

/**
 * The tick's T3 worktree prune. Does nothing when `t3WorktreePrune` is false or the last run is under
 * T3_PRUNE_INTERVAL_HOURS old. Otherwise marks the run started (so a slow or crashing run isn't retried every tick),
 * scans within the doctor's budget with a 24h age floor (skipping repos the config excludes now, even if the cached
 * repo list predates that), removes what is removable within PRUNE_BUDGET_MS, logs each removal and failure as it
 * happens, and records the run. Never throws: a failure is logged, and recorded when it can be. Returns the recorded run, if any.
 */
export function t3PruneTick(io: T3PruneIO = realT3PruneIO, tickDeadline?: number): T3PruneRun | null {
  try {
    const cfg = io.loadConfig();
    if (cfg.t3WorktreePrune === false) return null;
    const state = io.loadState();
    const now = io.now();
    if (!t3PruneDue(state.t3Prune, now)) return null;
    if (tickDeadline !== undefined && tickDeadline - now < T3_PRUNE_MIN_TIME_MS) {
      io.log("t3-prune: due, but this tick has too little time left; the next tick runs it");
      return null;
    }
    const at = new Date(now).toISOString();
    io.updateState((s) => void (s.t3Prune = { ...s.t3Prune, lastRunAt: at }));
    let run: T3PruneRun;
    try {
      const repos = (state.repoCache?.repos ?? []).filter((r) => !isExcluded(cfg, r.slug));
      run = { at, ...pruneOnce(io, cfg, repos, Math.min(io.now() + PRUNE_BUDGET_MS, tickDeadline ?? Infinity)) };
    } catch (e) {
      run = { at, removed: 0, failed: 0, left: 0, error: tickErrorText(e) };
      io.log(`t3-prune failed: ${run.error}`);
    }
    io.updateState((s) => recordT3PruneRun(s, run, now));
    return run;
  } catch (e) {
    io.log(`t3-prune failed: ${tickErrorText(e)}`);
    return null;
  }
}

function pruneOnce(io: T3PruneIO, cfg: Pick<Config, "t3Home">, repos: RepoInfo[], deadline: number): Omit<T3PruneRun, "at"> {
  const inv = inventoryT3Worktrees(io.worktreeIO(cfg, repos, DOCTOR_GIT_TIMEOUT_MS), { budgetMs: DOCTOR_SCAN_BUDGET_MS, minAgeMinutes: AUTO_MIN_AGE_HOURS * 60 });
  // Logged as each happens (a removal right after git removed it, before its branch is handled), so a run killed
  // partway still leaves a line per change. Path and branch only: git's messages stay out of the log,
  // `agentctl t3-worktrees` shows why.
  const br = (b: string | null) => (b ? ` [${b}]` : "");
  const onRemoved = (w: T3Worktree) => io.log(`t3-prune: removed ${w.path}${br(w.branch)}`);
  const onOutcome = (o: PruneOutcome) => {
    if (!o.removed) io.log(`t3-prune: couldn't remove ${o.path}${br(o.branch)}`);
    else if (o.branch && !o.branchDeleted) io.log(`t3-prune: kept branch ${o.branch} of ${o.path}${o.error ? " (couldn't delete it)" : ""}`);
  };
  const outcomes = pruneT3Worktrees(inv, io.worktreeIO(cfg, repos, PRUNE_GIT_TIMEOUT_MS), {
    deadline,
    hardDeadline: deadline + T3_PRUNE_HARD_GRACE_MS,
    now: io.now,
    onRemoved,
    onOutcome,
  });
  const removed = outcomes.filter((o) => o.removed).length;
  const run: Omit<T3PruneRun, "at"> = { removed, failed: outcomes.length - removed, left: inv.worktrees.length - removed };
  if (!inv.state.readable) run.unreadable = inv.state.reason;
  if (inv.errors.length) run.scanErrors = inv.errors.length;
  if (inv.removable > outcomes.length) run.deferred = inv.removable - outcomes.length;
  io.log(
    `t3-prune: removed ${removed} of ${inv.worktrees.length} T3 worktrees, ${run.left} left` +
      `${run.failed ? `, ${run.failed} couldn't be removed` : ""}${run.unreadable ? "; T3 thread state unreadable, so nothing was removable" : ""}` +
      `${run.scanErrors ? `; ${run.scanErrors} scan error(s)` : ""}${run.deferred ? `; ${run.deferred} left for the next run (out of time)` : ""}`,
  );
  return run;
}

/**
 * The digest's Capacity line for the runs in its window, or null when the prune is off or nothing ran. Removals are
 * summed over the window (from `since`, when `hours` is only its rounded length); what is left, what failed, and why nothing could be removed come from the latest run.
 */
export function t3PruneLine(cfg: Pick<Config, "t3WorktreePrune">, state: Pick<State, "t3Prune">, now: number, hours: number, since = now - hours * HOUR): string | null {
  if (cfg.t3WorktreePrune === false) return null;
  const runs = (state.t3Prune?.runs ?? []).filter((r) => Date.parse(r.at) >= since);
  if (!runs.length) return null;
  const last = runs[runs.length - 1];
  const pruned = runs.reduce((n, r) => n + (r.removed || 0), 0);
  const notes = [
    last.error ? `the last run failed (${last.error}; see pump.log)` : "",
    last.unreadable ? "T3 thread state unreadable, so cleanup is off" : "",
    last.failed ? `${last.failed} couldn't be removed (see agentctl t3-worktrees)` : "",
    last.scanErrors ? `the last scan was incomplete (see agentctl t3-worktrees)` : "",
    last.deferred ? `${last.deferred} left for the next run (out of time)` : "",
  ].filter(Boolean);
  return `- T3 worktrees: pruned ${pruned} in the last ${hours}h${last.error ? "" : `, ${last.left} left`}${notes.length ? `; ${notes.join("; ")}` : ""}`;
}
