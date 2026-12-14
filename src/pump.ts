import { existsSync, readFileSync, statSync } from "node:fs";
import { readClaudeLogin, trackClaudeLogin, type ClaudeLogin } from "./claudelogin";
import { loadConfig, PATHS, searchScopes, type Config } from "./config";
import { DECISION_LABEL, decisionDue, isExcluded, leftDecisions, pendingCounts, syncAnswers, urgentPending, viewIssue } from "./decisions";
import { comment, commentChecked, editLabels, ensureLabels, issueView, LABELS_VERSION, prsForHead, searchOpenIssuesByLabels, type IssueRef } from "./github";
import { firstErrorLine, PUMP_INTERVAL_MINUTES, tickErrorText, trackDigest, trackQuotaUnknown, trackStuckWorktrees, trackTickFailure, trackUpkeep, type UpkeepReport } from "./faults";
import { applyHandoff, needsHandoff, readHandoff, type Handoff, type HandoffIO } from "./handoff";
import { describe } from "./jobs";
import { syncLocalCheckout, type LocalSync } from "./localsync";
import { housekeep } from "./prune";
import { T3_PRUNE_TICK_DEADLINE_MS, t3PruneTick } from "./t3prune";
import { describeProjection, fetchQuota, projectWeek, type QuotaView } from "./quota";
import { allRepos } from "./repos";
import { reconcileRoadmaps } from "./roadmap";
import { selectLaunches, type Launch } from "./select";
import { liveCheckoutTick } from "./livecheckout";
import { checkT3Schedules, trackT3Schedules, type T3ScheduleReading } from "./t3schedules";
import { failingOutsideChecks, ghAuthed, timerActive, type OutsideProbe } from "./outsidechecks";
import { realSelfUpdateIO, recordedHold, selfUpdateTick } from "./selfupdate";
import { reconcileUmbrellas } from "./stack";
import { probeHold, probeNote, startStreak } from "./startstreak";
import { log, memAvailableMb } from "./sh";
import {
  ACTIVE, activeWebhookError, commitState, releaseTickLock, tryTickLock, dayKey, describeWebhookError, ensureDirs, failedAttempts, listJobs, listJobsStrict, loadJob, loadState, neverStarted, newJobId, recordWebhookFailure, repoState,
  saveJob, updateJob, updateState, writeJson, type Job, type RepoInfo, type State, type UpkeepCheck,
} from "./store";
import { removeWorkspace, sweepWorktrees } from "./workspace";

export function readWebhook(): string | null {
  try {
    const url = readFileSync(PATHS.webhook, "utf8").trim();
    return url.startsWith("https://") ? url : null;
  } catch {
    return null;
  }
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * When KICK was last written, in ms since the epoch; 0 when there's no KICK. kick() (src/jobs.ts) writes the time into
 * it with the clock tick() reads; a file's mtime comes from the kernel's coarser clock and can lag it by several ms, so
 * a kick early in a pass could read as before the pass started. The mtime is only the fallback for an old or hand-made
 * KICK whose contents aren't such a time.
 */
export function kickedAt(path: string = PATHS.kick): number {
  try {
    const text = readFileSync(path, "utf8").trim();
    if (ISO_TIME.test(text)) {
      const t = Date.parse(text);
      if (Number.isFinite(t)) return t;
    }
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * One pass of a tick. Resolves to true when no further pass may run this tick: the webhook refused or didn't answer
 * a launch, or the live checkout was just self-updated (the old code is still loaded). Rejects when the pass failed,
 * including a pass whose GitHub search failed but that still ended early and saved its status and state. Tests swap
 * it out.
 */
export type TickPass = (dryRun: boolean) => Promise<boolean>;

/** The tick's throttled T3 worktree prune (src/t3prune.ts), given the time by which it must be done. Tests swap it out. */
export type T3Prune = (tickDeadline: number) => unknown;

export async function tick(opts: { dryRun?: boolean } = {}, pass: TickPass = tickOnce, t3Prune: T3Prune = (d) => t3PruneTick(undefined, d)) {
  ensureDirs();
  if (!tryTickLock()) return log("tick: another tick is running; skipping");
  const tickStarted = Date.now();
  try {
    // Prune old job records and rotate pump.log, under the lock and before any pass, so also while paused. Never throws.
    if (!opts.dryRun) housekeep();
    try {
      // A worker that finishes mid-tick writes KICK; run another pass so its slot is refilled right away.
      for (let i = 0; i < 3; i++) {
        const started = Date.now();
        const stop = await pass(!!opts.dryRun);
        // A completed pass, early returns (paused, slots busy, a refused webhook) included, ends a run of failures;
        // so a kicked pass that throws after it starts a new one. A pass whose search failed never gets here: it
        // throws even when it ends early (tickOnce), so the failure is recorded below rather than cleared.
        if (!opts.dryRun && loadState().tickFailure) updateState((s) => void delete s.tickFailure);
        // Another pass would only POST to the failing webhook again; the next tick retries it.
        if (stop) break;
        if (opts.dryRun || kickedAt() < started) break;
      }
    } catch (e) {
      // Without this, a pass that throws (GitHub rate limit, gh logged out) reaches only journald. Recorded for the
      // tick-failing fault (src/faults.ts), then rethrown, so the process still exits non-zero.
      if (!opts.dryRun) recordTickFailure(e);
      throw e;
    }
  } finally {
    // The dead T3 worktrees, at most every 6 hours, under the lock and after the passes (also when one threw), so a
    // self-update's time comes first and the prune gets what is left of the tick. t3PruneTick never throws; the
    // guard keeps any stand-in honest.
    if (!opts.dryRun)
      try {
        t3Prune(tickStarted + T3_PRUNE_TICK_DEADLINE_MS);
      } catch (e) {
        log(`t3-prune failed: ${tickErrorText(e)}`);
      }
    releaseTickLock();
  }
}

function recordTickFailure(e: unknown) {
  try {
    log(`tick failed: ${tickErrorText(e)}`);
    updateState((s) => trackTickFailure(s, e, Date.now()));
  } catch (e2) {
    // Never hide the pass's own error behind this one.
    log(`tick failed, and recording it failed too: ${tickErrorText(e2)}`);
  }
}

/**
 * What one pass talks to outside the pump: config, GitHub, git, the quota dashboard, /proc, the self-update, the
 * `claude` CLI, T3's database and the webhook. State, job records and the files under PATHS stay real. Tests swap these out.
 */
export type TickIO = {
  loadConfig: typeof loadConfig;
  selfUpdateTick: typeof selfUpdateTick;
  realSelfUpdateIO: typeof realSelfUpdateIO;
  liveCheckoutTick: typeof liveCheckoutTick;
  claudeLogin: (now: number) => ClaudeLogin;
  /** What is wrong with T3's copies of the pipeline's schedules; null when that can't be told. */
  t3Schedules: (cfg: Config) => T3ScheduleReading | null;
  syncAnswers: typeof syncAnswers;
  sweepWorktrees: () => ReturnType<typeof sweepWorktrees>;
  readWebhook: typeof readWebhook;
  reap: (cfg: Config, state: State, now: number) => void;
  reconcileUmbrellas: typeof reconcileUmbrellas;
  reconcileRoadmaps: typeof reconcileRoadmaps;
  allRepos: typeof allRepos;
  fetchQuota: (cfg: Config, nowMs: number) => Promise<QuotaView>;
  memAvailableMb: typeof memAvailableMb;
  searchOpenIssuesByLabels: (scopes: string[], labels: string[]) => Map<string, IssueRef[]>;
  issueView: typeof issueView;
  syncLocalCheckout: typeof syncLocalCheckout;
  pendingCounts: typeof pendingCounts;
  urgentPending: typeof urgentPending;
  launchAll: (cfg: Config, state: State, launches: Launch[], quota: QuotaView, webhook: string, repos: RepoInfo[]) => Promise<{ launched: number; held: number }>;
  editLabels: typeof editLabels;
  /** Posts an issue comment, throwing when it fails. */
  comment: (repo: string, n: number, body: string) => void;
  viewIssue: HandoffIO["viewIssue"];
  prsForHead: HandoffIO["prsForHead"];
};

export const realTickIO: TickIO = {
  loadConfig,
  selfUpdateTick,
  realSelfUpdateIO,
  liveCheckoutTick,
  claudeLogin: (now) => readClaudeLogin(now),
  t3Schedules: (cfg) => checkT3Schedules(cfg),
  syncAnswers,
  sweepWorktrees: () => sweepWorktrees(),
  readWebhook,
  reap: (cfg, state, now) => reap(cfg, state, now),
  reconcileUmbrellas,
  reconcileRoadmaps,
  allRepos,
  fetchQuota: (cfg, nowMs) => fetchQuota(cfg, nowMs),
  memAvailableMb,
  searchOpenIssuesByLabels: (scopes, labels) => searchOpenIssuesByLabels(scopes, labels),
  issueView,
  syncLocalCheckout,
  pendingCounts,
  urgentPending,
  launchAll: (cfg, state, launches, quota, webhook, repos) => launchAll(cfg, state, launches, quota, webhook, repos),
  editLabels,
  comment: (repo, n, body) => commentChecked(repo, n, body),
  viewIssue,
  prsForHead,
};

/**
 * Doctor's outside checks, as the tick reads them: the self-update asks which still fail before it spends a retry on
 * them (#105). The same predicates as doctor's lines, over the tick's own state, webhook and quota reader.
 */
export function outsideProbe(cfg: Config, state: Pick<State, "webhookError">, io: Pick<TickIO, "readWebhook" | "fetchQuota">): OutsideProbe {
  return {
    gh: ghAuthed,
    // A missing URL isn't a recovery: doctor's run inside the update would fail on `webhook URL configured` instead.
    webhook: () => {
      const hook = io.readWebhook();
      return !!hook && !activeWebhookError(state, hook);
    },
    quota: async () => (await io.fetchQuota(cfg, Date.now())).state !== "unknown",
    timer: timerActive,
  };
}

/** The labels a pass picks launches from. */
const LAUNCH_LABELS = ["agent:ready", "agent:improvement", "agent:stacked", "agent:paused"];

/** A gap between two passes longer than this means the pump was down. A tick runs at most 15 min (agent-pump.service), so normal gaps stay below it. */
export const PUMP_DOWN_MINUTES = 2 * PUMP_INTERVAL_MINUTES;

type PassTimes = Pick<State, "lastPassAt" | "pumpResumedAt">;

/** How long the pump had been down at `now`, in ms: the machine was off or asleep, or the timer was stopped. 0 when it wasn't. */
function pumpDownMs(state: PassTimes, now: number): number {
  // No pass on record or a malformed time gives NaN, and a time in the future (the clock moved back) a negative gap.
  const gap = now - Date.parse(state.lastPassAt ?? "");
  return gap > PUMP_DOWN_MINUTES * 60_000 ? gap : 0;
}

/**
 * When the pump last came back from being down, in ms since the epoch; 0 when that isn't known. While it's still down
 * at `now`, that is `now`: a pass starting now would record it. Workers can't beat while the machine is off, so a job's
 * silence counts only from here (stallReason).
 */
export function pumpResumed(state: PassTimes, now: number): number {
  if (pumpDownMs(state, now)) return now;
  const at = Date.parse(state.pumpResumedAt ?? "");
  return at <= now ? at : 0;
}

/** Note in `state` that a pass starts at `now`, and whether the pump was down before it. */
function trackPass(state: State, now: number) {
  const down = pumpDownMs(state, now);
  if (down) {
    const active = listJobs().filter((j) => ACTIVE.includes(j.status)).length;
    if (active) log(`pump was down ${Math.round(down / 60_000)} min (last pass ${state.lastPassAt}); ${active} active job(s) get a fresh heartbeat window`);
    state.pumpResumedAt = new Date(now).toISOString();
  }
  state.lastPassAt = new Date(now).toISOString();
}

export async function tickOnce(dryRun: boolean, io: TickIO = realTickIO): Promise<boolean> {
  const now = Date.now();
  const state = loadState();
  // What the pass changes is saved on top of what other writers (e.g. a job finishing) saved meanwhile. `base` moves
  // forward with each save, and `saved` is set once the pass's final save is done.
  const pass: PassSave = { base: structuredClone(state), saved: false };
  if (!dryRun) {
    trackPass(state, now);
    trackDigest(state, now);
    // Saved before anything else, so a pass that can't load its config, is killed or is cut off by a shutdown still
    // counts as one. If this save fails, the pass's own save writes it.
    try {
      commitState(pass.base, state);
      pass.base = structuredClone(state);
    } catch (e) {
      log(`recording the pass failed: ${(e as Error).message}`);
    }
  }
  const cfg = io.loadConfig();
  try {
    return await runPass(dryRun, io, cfg, state, pass, now);
  } catch (e) {
    // A pass that throws still saves what it did so far (a reaped plan's cooldown, plan turns already taken, local
    // sync results), as an early end would. The error then goes on to tick() unchanged, even if this save fails too.
    if (!dryRun && !pass.saved) {
      try {
        commitState(pass.base, state);
      } catch (e2) {
        log(`saving state after a failed pass failed: ${(e2 as Error).message}`);
      }
    }
    throw e;
  }
}

/** Where a pass's state save stands: what it was last saved on top of, and whether its final save is done. */
type PassSave = { base: State; saved: boolean };

async function runPass(dryRun: boolean, io: TickIO, cfg: Config, state: State, pass: PassSave, now: number): Promise<boolean> {
  const status: Record<string, unknown> = { at: new Date(now).toISOString(), dryRun };
  // Every label the pass reads, in every search scope (each owner, then each contributor repo no owner covers), comes
  // from one GitHub request: back-to-back searches tripped GitHub's secondary rate limit. Each pass searches afresh,
  // since a finished worker changes labels between passes.
  const searchLabels = (labels: string[]): Map<string, IssueRef[]> => io.searchOpenIssuesByLabels(searchScopes(cfg), labels);
  let labeled: Map<string, IssueRef[]> | undefined;
  // Set when the pass itself changed labels after that search (an answer closed a decision issue and unblocked
  // others, an umbrella check closed an issue), so selection searches the launch labels again. Rare, so most passes
  // still make one search.
  let relabeled = false;
  // A failed search, held until the pass needs the launch labels, so early ends (paused, slots busy) still complete.
  let searchFailed: { error: unknown } | undefined;
  const done = (decision: string): false => {
    if (searchFailed) log(`decision sync failed: ${tickErrorText(searchFailed.error)}`);
    status.decision = decision;
    if (dryRun) console.log(JSON.stringify(status, null, 2));
    else {
      writeJson(PATHS.status, status);
      commitState(pass.base, state);
      pass.saved = true;
    }
    log(`tick${dryRun ? " (dry run)" : ""}: ${decision}`);
    // The pass completed (status and state saved, the decision logged), but its search failed: throw that now, so
    // tick() records it for the tick-failing fault instead of taking the early end as a clean pass and clearing it.
    // Otherwise a logged-out gh or a lasting rate limit would stay hidden while paused, every slot is busy, quota is
    // exhausted or launches are held, and the owner's answers would go unrecorded without a word.
    if (searchFailed) throw searchFailed.error;
    return false;
  };

  // Self-update of the live checkout (opt-in, `selfUpdate`). First, so an update starts on a fresh tick's time budget.
  // While it holds, the tick still syncs, sweeps and reaps below, but launches nothing.
  let hold: string | null = null;
  if (!dryRun) {
    const persist = () => {
      commitState(pass.base, state);
      pass.base = structuredClone(state);
    };
    const suIO = io.realSelfUpdateIO(persist, undefined, (labels) => failingOutsideChecks(labels, outsideProbe(cfg, state, io)));
    try {
      const su = await io.selfUpdateTick(cfg, state, suIO);
      if (su.action === "updated") {
        // Stop here: this process still runs the old code. The next tick, a fresh process, runs the new one.
        status.selfUpdate = { from: su.from, to: su.to };
        done(su.decision);
        return true;
      }
      if (su.action === "hold") hold = su.decision;
      if (su.action === "none") status.selfUpdate = su.note;
    } catch (e) {
      log(`self-update failed: ${(e as Error).message}`);
      hold = recordedHold(cfg, state.selfUpdate);
    }
    // With self-update off: how far the live checkout is behind origin, read-only and at most hourly (a fault after 24h).
    // It never throws, but a fault here must still never change the tick.
    try {
      await io.liveCheckoutTick(cfg, state, suIO);
    } catch (e) {
      log(`live checkout check failed: ${(e as Error)?.message ?? e}`);
    }
    // T3's copies of the schedule prompts against this checkout's, also while paused: a warning at most, never a hold.
    // The process that just self-updated stopped above, so this always compares with the files of the code that runs.
    try {
      trackT3Schedules(state, cfg.t3ScheduleCheck === false ? null : io.t3Schedules(cfg), now);
    } catch (e) {
      log(`T3 schedule check failed: ${tickErrorText(e)}`);
    }
  } else hold = recordedHold(cfg, state.selfUpdate);

  // This machine's Claude sign-in, also while paused, so its fault stays current. Once it has ended no worker can run,
  // so like the self-update's hold the pass does everything but launch; the first pass after a new sign-in launches again.
  // By the clock, not the pass's start: the self-update's work above can take minutes, and so can the rest of the pass.
  const login = io.claudeLogin(Date.now());
  const loginEnded = () => trackClaudeLogin(state, login, cfg.claudeLoginHold !== false, Date.now());
  const loginHold = "holding launches: this machine's Claude sign-in has ended (run `claude auth login`)";
  if (loginEnded()) hold ??= loginHold;

  if (!dryRun) {
    // Answers the owner wrote on decision issues on GitHub. Recorded even while paused (it only records),
    // and before selection, so the repo gets the next improvement turn.
    try {
      labeled = searchLabels([DECISION_LABEL, ...LAUNCH_LABELS]);
    } catch (e) {
      searchFailed = { error: e };
    }
    if (labeled) {
      // Not the excluded repos': syncAnswers skips them, so they'd look changed on every pass.
      const decisions = labeled.get(DECISION_LABEL)!.filter((i) => !isExcluded(cfg, i.repo));
      // Recording an answer closes its decision issue and unblocks others. Only a decision issue the sync looks at (changed
      // since the last look, gone from the open list, or a failed recording whose retry is due) can carry a new answer, so
      // then the launch labels are searched again, whether recording succeeds, fails partway or finds nothing to record. A
      // failure still waiting for its retry doesn't, so it can't make every tick search twice.
      if (decisions.some((i) => decisionDue(state, i, now)) || leftDecisions(cfg, state, decisions, now).some((d) => d.due)) relabeled = true;
      try {
        const got = io.syncAnswers(cfg, state, decisions, undefined, now);
        if (got.length) status.decisionsRecorded = got;
      } catch (e) {
        log(`decision sync failed: ${(e as Error).message}`);
      }
    }
    // Finished jobs' worktrees that finish() or the reaper couldn't delete. Also while paused: it only cleans up.
    try {
      const swept = io.sweepWorktrees();
      for (const p of swept.removed) log(`sweep: removed leftover worktree ${p}`);
      for (const f of swept.failed) if (!state.stuckWorktrees?.some((s) => s.path === f.path)) log(`sweep: can't remove ${f.path} (${f.jobId}): ${f.error}`);
      trackStuckWorktrees(state, swept.failed, now);
    } catch (e) {
      log(`worktree sweep failed: ${(e as Error).message}`);
    }
  }
  const readQuota = async () => {
    const q = await io.fetchQuota(cfg, now);
    trackQuotaUnknown(state, q.state, now);
    return q;
  };
  // Paused or not configured, nothing launches, but the quota is still read so quotaUnknownSince follows the feed: a
  // feed that came back clears the quota-unknown fault, a still-dead one keeps it (#100). A pass that can launch reads
  // it later, after reaping and the umbrella and roadmap checks, so its launches use a fresh reading.
  // A reading that throws (a malformed config the quota read trips over) leaves the record as it is and still ends
  // the pass paused or not configured, as before the read moved here.
  const idle = async (decision: string) => {
    try {
      status.quota = await readQuota();
    } catch (e) {
      log(`quota read failed: ${(e as Error).message}`);
    }
    return done(decision);
  };
  if (existsSync(PATHS.paused) && !dryRun) return idle("paused (agentctl resume to restart)");
  const webhook = io.readWebhook();
  if (!webhook && !dryRun) return idle("not configured: no webhook URL in ~/.agent-workflow/secrets/webhook-url");
  if (!dryRun) io.reap(cfg, state, now);
  // One upkeep check over every eligible repo. What fails is recorded per repo, for the upkeep-failing fault.
  const upkeep = (check: UpkeepCheck, reconcile: (repos: RepoInfo[], report: UpkeepReport) => string[]): string[] => {
    try {
      const repos = io.allRepos(cfg, state).filter((r) => r.eligible);
      const outcomes = new Map<string, string | null>();
      try {
        return reconcile(repos, (repo, error) => void outcomes.set(repo, error));
      } catch (e) {
        // A throw without a failed repo reported (a read that covers them all) counts against every repo still without an outcome.
        if (![...outcomes.values()].some((o) => o !== null)) for (const r of repos) if (!outcomes.has(r.slug)) outcomes.set(r.slug, (e as Error).message);
        throw e;
      } finally {
        if (!dryRun) trackUpkeep(state, check, repos.map((r) => r.slug), outcomes, now);
      }
    } catch (e) {
      log(`${check} check failed: ${firstErrorLine((e as Error).message)}`);
      return [];
    }
  };
  // Before the slot checks, so it runs while every worker is busy too.
  const fixed = upkeep("umbrella", (repos, report) => io.reconcileUmbrellas(repos, cfg, dryRun, undefined, report));
  if (fixed.length) {
    status.umbrellas = fixed;
    if (!dryRun) for (const f of fixed) log(`umbrella: ${f}`);
    if (!dryRun && fixed.some((f) => f.includes(": closed, "))) relabeled = true;
  }
  // After the umbrella check, so issues it just closed show as done.
  const roadmaps = upkeep("roadmap", (repos, report) => io.reconcileRoadmaps(repos.map((r) => r.slug), dryRun, undefined, report));
  if (roadmaps.length) {
    status.roadmaps = roadmaps;
    if (!dryRun) for (const r of roadmaps) log(`roadmap: ${r}`);
  }

  const jobs = listJobs();
  // After the reaper, and before the slot checks, so it also runs while every worker is busy. Only with this pass's own
  // search: a dry run has none yet, and a failed one is thrown below.
  if (!dryRun && labeled) healWorking(io, cfg, state, labeled, now);
  const active = jobs.filter((j) => ACTIVE.includes(j.status));
  const quota = await readQuota();
  const projection = projectWeek(quota, now);
  const mem = io.memAvailableMb();
  const limit = Math.min(cfg.maxWorkers, quota.maxWorkers);
  // Free memory is read once per tick, so don't start more workers than it can hold above the floor.
  const memSlots = Math.max(1, Math.floor((mem - cfg.minFreeMemMb) / (cfg.memPerWorkerMb ?? 500)));
  const slots = Math.min(limit - active.length, memSlots);
  Object.assign(status, { quota, projection: describeProjection(projection, quota.week?.budget), memMb: mem, limit, memSlots, slots, active: active.map(describe) });
  if (hold) return done(hold);
  // T3 takes launches but its workers don't start: one probe at a time, with growing waits, until one is claimed.
  const streak = startStreak(jobs, now);
  const backoff = streak && probeHold(streak, now);
  if (backoff) return done(backoff);
  if (slots <= 0)
    return done(quota.state === "exhausted" ? `quota exhausted, waiting: ${quota.detail}` : cfg.maxWorkers <= 0 ? "maxWorkers is 0, so nothing launches" : "all worker slots busy");
  if (mem < cfg.minFreeMemMb) return done(`low memory: ${mem} MB free (< ${cfg.minFreeMemMb})`);

  const repos = io.allRepos(cfg, state).filter((r) => r.eligible);
  // The search failed earlier in this pass: throw it now, so the tick-failing fault records it. tickOnce saves what
  // the pass did so far (a reaped job's retry cooldown, quota bookkeeping), as an early end would.
  if (searchFailed) throw searchFailed.error;
  // A dry run doesn't sync answers, so it searches here, for the launch labels only.
  if (!labeled || relabeled) labeled = searchLabels(LAUNCH_LABELS);
  const ready = labeled.get("agent:ready")!;
  const improvements = labeled.get("agent:improvement")!;
  const stacked = labeled.get("agent:stacked")!;
  const pausedRepos = new Set(labeled.get("agent:paused")!.filter((i) => i.labels.includes("agent:vision")).map((i) => i.repo.toLowerCase()));
  const planBlocked = new Set<string>();
  const blockedRepos = new Set<string>();
  const synced = new Map<string, LocalSync>();
  const select = () =>
    selectLaunches({ cfg, now, slots: streak ? 1 : slots, repos, jobs, ready, improvements, stacked, pausedRepos, planBlocked, blockedRepos, planAllowed: projection.planAllowed, answered: io.pendingCounts(), answeredUrgent: io.urgentPending(), state });

  // Pick launches, re-selecting whenever a candidate turns out to be unusable:
  //  - a plan whose repo's last filed improvement isn't stacked/closed yet (GitHub search can lag), or
  //  - a repo whose local checkout in grindDir can't be brought in sync with origin.
  // Each repo#issue is viewed once per pass, even across re-selections. A failed read (null) isn't kept, so a
  // re-selection asks again rather than letting a plan through on an answer GitHub never gave.
  const viewed = new Map<string, NonNullable<ReturnType<typeof io.issueView>>>();
  const viewOnce = (repo: string, n: number) => {
    const k = `${repo.toLowerCase()}#${n}`;
    const v = viewed.get(k) ?? io.issueView(repo, n);
    if (v) viewed.set(k, v);
    return v;
  };
  let sel = select();
  for (let i = 0; i < repos.length * 2 + 2; i++) {
    let retry = false;
    // Check every plan in this selection (not just the first), then re-select once for all the repos found blocked.
    for (const plan of sel.launches.filter((l) => l.mode === "plan")) {
      const last = state.repos[plan.repo]?.lastPlanIssue;
      if (!last) continue;
      const v = viewOnce(plan.repo, last);
      if (v && v.state === "OPEN" && !v.labels.includes("agent:stacked")) {
        planBlocked.add(plan.repo.toLowerCase());
        retry = true;
      }
    }
    for (const l of retry ? [] : sel.launches) {
      const k = l.repo.toLowerCase();
      if (synced.has(k)) continue;
      // Local first: if the owner's checkout is ahead, push it; if behind, pull it. Dry runs only check.
      const res = io.syncLocalCheckout(repos.find((r) => r.slug === l.repo)!, cfg, dryRun);
      synced.set(k, res);
      if (!dryRun) repoState(state, l.repo).localSync = { status: res.status, detail: res.detail, at: new Date().toISOString() };
      if (!["in-sync", "no-local"].includes(res.status)) log(`local checkout ${l.repo}: ${res.status} — ${res.detail}`);
      if (res.blocking) {
        blockedRepos.add(k);
        retry = true;
        break;
      }
    }
    if (!retry) break;
    sel = select();
  }
  Object.assign(status, {
    pipelineEmpty: sel.pipelineEmpty,
    planAllowed: projection.planAllowed,
    queue: { ready: ready.length, improvements: improvements.length, stacked: stacked.length, pausedRepos: [...pausedRepos] },
    localSync: Object.fromEntries([...synced].map(([k, v]) => [k, `${v.status}: ${v.detail}`])),
    launches: sel.launches,
  });
  const probing = streak ? probeNote(streak) : "";
  // It may have ended while the pass worked.
  if (loginEnded()) return done(loginHold);
  if (dryRun) return done(sel.launches.length ? `would launch ${sel.launches.length}${probing}` : "nothing to launch");
  const { launched, held } = await io.launchAll(cfg, state, sel.launches, quota, webhook!, repos);
  for (const d of Object.keys(state.plansByDay)) if (Date.parse(d) < now - 14 * 86_400_000) delete state.plansByDay[d];
  const idleWhy = !sel.pipelineEmpty || projection.planAllowed
    ? ""
    : Number.isNaN(projection.projectedPct)
      ? ` (queue empty; no new improvement ideas without a fresh quota reading: ${quota.detail})`
      : " (queue empty; no new improvement ideas while the week is on track to run out early)";
  const e = held >= 0 ? state.webhookError : undefined;
  const refused = e ? `the webhook ${e.status ? "refused" : "failed"} a launch (${describeWebhookError(e)})${held ? `; ${held} more held for the next tick` : ""}` : "";
  if (refused) status.webhookError = e;
  done(launched ? `launched ${launched} job(s)${probing}${refused ? `; ${refused}` : ""}` : refused || (sel.launches.length ? "launch failed" : `nothing to launch${idleWhy}`));
  return held >= 0;
}

/** How long after a job on an issue ended the heal leaves the issue's agent:working alone: its finish may still be cleaning up. */
export const HEAL_GRACE_MS = 10 * 60_000;

/**
 * The label edit that clears one stale agent:working, as its last job's own cleanup would have made it. With `handoff`
 * (that last job), the label to add isn't known from the search: it takes a fresh read (src/handoff.ts).
 */
export type WorkingHeal = { issue: IssueRef; add: string[]; remove: string[]; capped?: { jobId: string; fails: number }; handoff?: Job };

/**
 * The issues among `issues` (in the `repos` slugs) that carry agent:working while no job is working on them: none
 * launched or running for that repo and issue, and none that ended within HEAL_GRACE_MS. Each issue once, with the edit
 * the issue's last job's cleanup (finish() or the reaper) would have made, so a failed one is made good, not undone:
 *  - its last job failed or stalled at the attempt cap: agent:needs-human goes on as agent:working comes off, so the
 *    cap still stops the issue until the owner removes agent:needs-human (not when its last job never started: that is
 *    no attempt, and the owner may have removed the label to allow this very try);
 *  - its last job was a task that finished done, and the issue has agent:ready without agent:review: that is the old
 *    approval (finish() clears it), not the owner's new request, so it comes off too;
 *  - its last job finished blocked, or was an implement job that finished done: the label its worker hands off with has
 *    to be there before agent:working comes off (`handoff`), or the issue would launch again every time;
 *  - otherwise only agent:working comes off.
 */
export function staleWorking(issues: IssueRef[], jobs: Job[], repos: string[], now: number, maxAttempts: number): WorkingHeal[] {
  const key = (repo: string, n: number) => `${repo.toLowerCase()}#${n}`;
  const inScope = new Set(repos.map((r) => r.toLowerCase()));
  const busy = new Set<string>();
  const last = new Map<string, Job>();
  for (const j of jobs) {
    if (!j.issue) continue;
    const k = key(j.repo, j.issue);
    const ended = Date.parse(j.finishedAt ?? j.heartbeatAt ?? j.startedAt ?? j.createdAt);
    if (ACTIVE.includes(j.status) || !(now - ended >= HEAL_GRACE_MS)) busy.add(k);
    const prev = last.get(k);
    if (!prev || prev.createdAt < j.createdAt) last.set(k, j);
  }
  const seen = new Set<string>();
  const heals: WorkingHeal[] = [];
  for (const i of issues) {
    const k = key(i.repo, i.number);
    if (seen.has(k) || !i.labels.includes("agent:working") || !inScope.has(i.repo.toLowerCase()) || busy.has(k)) continue;
    seen.add(k);
    const j = last.get(k);
    const fails = j ? failedAttempts(jobs, j.repo, i.number) : 0;
    if (j && !neverStarted(j) && (j.status === "stalled" || (j.status === "failed" && !j.launchFailed)) && fails >= maxAttempts)
      heals.push({ issue: i, add: i.labels.includes("agent:needs-human") ? [] : ["agent:needs-human"], remove: ["agent:working"], capped: { jobId: j.id, fails } });
    else if (j?.mode === "task" && j.status === "done" && i.labels.includes("agent:ready") && !i.labels.includes("agent:review"))
      heals.push({ issue: i, add: [], remove: ["agent:working", "agent:ready"] });
    else if (j && needsHandoff(j)) heals.push({ issue: i, add: [], remove: ["agent:working"], handoff: j });
    else heals.push({ issue: i, add: [], remove: ["agent:working"] });
  }
  return heals;
}

/**
 * Clears agent:working from the issues in the pass's search results that no job is working on (staleWorking), in the
 * repos the pump works in. finish(), the reaper and a failed launch each remove it once, and a failed removal there
 * was only logged, while selection skips an issue carrying it: so one gh blip left the issue (and, for an improvement,
 * its repo's plan turns) frozen. The edit is the one that cleanup meant to make (see staleWorking); one that puts the
 * attempt cap's agent:needs-human on also posts the note the lost cleanup would have. The pass's results get the same
 * edit, so selection sees the issue as GitHub now does. A failed edit is logged and tried again next tick; nothing here
 * fails the pass.
 */
function healWorking(io: Pick<TickIO, "allRepos" | "editLabels" | "comment" | "issueView" | "viewIssue" | "prsForHead">, cfg: Config, state: State, labeled: Map<string, IssueRef[]>, now: number) {
  try {
    // Every job record, read strictly: listJobs() leaves out one it can't read, and a running job left out would look
    // like no job at all. Then nothing is cleared this tick.
    let jobs: Job[];
    try {
      jobs = listJobsStrict();
    } catch (e) {
      log(`stale agent:working check skipped: ${tickErrorText(e)}`);
      return;
    }
    const repos = io.allRepos(cfg, state).filter((r) => r.eligible).map((r) => r.slug);
    for (const h of staleWorking([...labeled.values()].flat(), jobs, repos, now, cfg.maxAttempts)) {
      const { repo, number } = h.issue;
      const ref = `${repo}#${number}`;
      // The search may be minutes old, and agent:ready with agent:review is the owner's new request: decide on a fresh
      // read, as finish() does. Unreadable, nothing changes until a later tick, so the old approval can't launch.
      let fresh: string[] | undefined;
      let handoff: Handoff | undefined;
      if (h.handoff) {
        try {
          handoff = readHandoff(h.handoff, jobs, cfg, io);
        } catch (e) {
          log(`couldn't check the hand-off of ${h.handoff.id} on ${ref}: ${tickErrorText(e)}; trying again next tick`);
          continue;
        }
        // A closed issue leaves every bucket, since selection takes what is in them as open.
        fresh = handoff.open ? handoff.labels : [];
        // agent:working came off since the search, so the cleanup did happen: a missing label is the owner's retry.
        if (!handoff.labels.includes("agent:working")) handoff = undefined;
        else h.add = handoff.add;
      }
      if (h.remove.includes("agent:ready")) {
        try {
          fresh = io.issueView(repo, number)?.labels;
        } catch {}
        if (!fresh) {
          log(`couldn't read ${ref} to clear its stale agent:working; trying again next tick`);
          continue;
        }
        if (!fresh.includes("agent:ready") || fresh.includes("agent:review")) h.remove = ["agent:working"];
      }
      try {
        if (!h.handoff) io.editLabels(repo, number, h.add, h.remove);
        else if (handoff) applyHandoff(h.handoff, handoff, h.remove, io, log);
      } catch (e) {
        log(`couldn't clear stale agent:working on ${ref}: ${tickErrorText(e)}`);
        continue;
      }
      // The edit, made on the pass's results too: on the fresh read when there was one, else on each result's own labels
      // (per-label searches can see an issue differently). The issue leaves the bucket of every label it no longer has
      // (an old agent:ready the edit removed, or one the owner removed since the search), since selection launches from
      // the buckets.
      const same = (x: IssueRef) => x.repo.toLowerCase() === repo.toLowerCase() && x.number === number;
      const edited = (labels: string[]) => [...labels.filter((l) => !h.remove.includes(l)), ...h.add];
      for (const [label, found] of labeled) {
        if (!edited(fresh ?? [label]).includes(label)) labeled.set(label, found.filter((x) => !same(x)));
        for (const x of found) if (same(x)) x.labels = edited(fresh ?? x.labels);
      }
      // And it joins the bucket of a label it got, so a healed agent:stacked counts toward the stack cap in this pass.
      for (const l of h.add) {
        const found = labeled.get(l);
        if (found && !found.some(same)) found.push({ ...h.issue, labels: edited(fresh ?? h.issue.labels) });
      }
      if (h.handoff && !handoff) continue;
      const also = [...h.add.map((l) => `added ${l}`), ...h.remove.filter((l) => l !== "agent:working").map((l) => `removed ${l}`)];
      log(`cleared stale agent:working on ${ref} (no active job${also.length ? `; ${also.join(", ")}` : ""})`);
      if (h.capped && h.add.length)
        try {
          io.comment(repo, number, `🤖 Agent job \`${h.capped.jobId}\` was attempt ${h.capped.fails} of ${cfg.maxAttempts}, so the pipeline has stopped retrying; marking this issue then failed, so it is marked now. Remove \`agent:needs-human\` to let it try again.`);
        } catch (e) {
          log(`stop note on ${ref} failed: ${tickErrorText(e)}`);
        }
    }
  } catch (e) {
    log(`stale agent:working check failed: ${tickErrorText(e)}`);
  }
}

/** What launching talks to outside the pump: the webhook POST and GitHub labels. Tests swap these out. */
export type LaunchIO = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  editLabels: typeof editLabels;
  ensureLabels: typeof ensureLabels;
};
const realIO: LaunchIO = { fetch: (url, init) => fetch(url, init), editLabels, ensureLabels };

/**
 * Launch in order, stopping at the first launch the webhook refuses or doesn't answer: a dead webhook fails the rest
 * too, and each try would add and remove agent:working on an issue for nothing. The next tick tries again.
 * `held` is how many launches were left out after such a failure, or -1 when there was none.
 */
export async function launchAll(cfg: Config, state: State, launches: Launch[], quota: QuotaView, webhook: string, repos: RepoInfo[], io: LaunchIO = realIO) {
  let launched = 0;
  for (const [i, l] of launches.entries()) {
    const r = await launch(cfg, state, l, quota, webhook, repos, io);
    if (r === "launched") launched++;
    if (r === "webhook-refused" || r === "webhook-unsure") return { launched, held: launches.length - i - 1 };
  }
  return { launched, held: -1 };
}

/** Keep any URL, and above all the secret webhook URL, out of what is stored and logged. */
function scrubUrls(text: string, webhook: string): string {
  return text.split(webhook).join("<webhook>").replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").replace(/\s+/g, " ").trim().slice(0, 200);
}

const SAFE_REASON = /^[a-z0-9_.-]{1,64}$/i;

/**
 * The short reason a webhook gave, e.g. "hook_not_found" from {"error":"hook_not_found"}. Nothing else from the body is
 * kept, so an error page can't put its text into state.json, pump.log or a job record.
 */
function webhookReason(body: string): string {
  if (body.length > 4096) return "";
  try {
    const j = JSON.parse(body);
    if (typeof j?.error === "string" && SAFE_REASON.test(j.error)) return j.error;
  } catch {}
  return "";
}

/** Connection errors that mean the POST never left this machine, so no thread can have started. */
const NOT_SENT = new Set(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
function neverSent(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } };
  return NOT_SENT.has(String(err?.code ?? err?.cause?.code ?? ""));
}

/**
 * - launched: T3 accepted the POST.
 * - webhook-refused: the webhook answered with an HTTP error, or the connection was refused: no thread started.
 * - webhook-unsure: no answer after the POST went out (timeout, dropped connection). T3 may have started the thread,
 *   so the job stays launched and the reaper settles it.
 * - failed: the repo's label setup or the issue's label edit failed before the POST: no thread started.
 * A refused or failed launch is saved with launchFailed, so it never counts as an attempt. Neither does one whose
 * worker never claims it (neverStarted), which the reaper settles.
 */
export type LaunchResult = "launched" | "webhook-refused" | "webhook-unsure" | "failed";

export async function launch(cfg: Config, state: State, l: Launch, quota: QuotaView, webhook: string, repos: RepoInfo[], io: LaunchIO = realIO): Promise<LaunchResult> {
  const repo = repos.find((r) => r.slug === l.repo)!;
  const rs = repoState(state, repo.slug);
  const now = new Date().toISOString();
  // The repo's labels, set up once per LABELS_VERSION. Recorded only once every label is in place: a setup that failed
  // (a gh blip) is retried by the next launch here, rather than leaving the repo without the labels every launch adds.
  let setupFailed: string | null = null;
  if (rs.labelsVersion !== LABELS_VERSION) {
    setupFailed = io.ensureLabels(repo.slug);
    if (!setupFailed) rs.labelsVersion = LABELS_VERSION;
  }
  const prior = l.issue ? failedAttempts(listJobs(), repo.slug, l.issue) : 0;
  const job: Job = {
    id: newJobId(l.mode, repo.slug, l.issue),
    mode: l.mode,
    repo: repo.slug,
    issue: l.issue,
    title: l.title,
    defaultBranch: repo.defaultBranch,
    status: "launched",
    attempt: prior + 1,
    quotaState: quota.state,
    teamAllowed: quota.teamAllowed,
    codexReview: quota.codexReview,
    createdAt: now,
    notes: [`${now} launched: ${l.reason}${l.title ? ` — ${l.title}` : ""}`],
  };
  if (setupFailed) {
    // Failed in its first save, so nothing (a crash, the reaper) can take it for a launched attempt. No label was
    // edited and nothing was POSTed; the next launch in this repo sets the labels up again.
    const msg = `label setup on ${repo.slug} failed: ${scrubUrls(setupFailed, webhook)}`;
    saveJob({ ...job, status: "failed", finishedAt: new Date().toISOString(), summary: `launch failed: ${msg}`, launchFailed: true, labelStepFailed: "setup" });
    log(`launch of ${job.id} failed: ${msg}`);
    return "failed";
  }
  if (l.issue) job.labelsPending = true;
  saveJob(job);
  const labelsSettled = { labelsPending: undefined }; // undefined, so it's left out of the saved JSON
  // A launch that may have started a thread uses up the repo's plan turn and a slot of the daily plan cap.
  const takePlanTurn = () => {
    if (l.mode !== "plan") return;
    rs.lastPlannedAt = now;
    const day = dayKey(new Date(now)); // the job's createdAt, so the reaper can give the slot back
    state.plansByDay[day] = (state.plansByDay[day] ?? 0) + 1;
  };
  // No thread started, so this isn't an attempt (launchFailed: failedAttempts skips it): fail the job and free its issue.
  const fail = (msg: string, why: "refused" | "labels"): LaunchResult => {
    // Only the fields it changes, applied to the fresh record.
    const failed = { status: "failed" as const, finishedAt: new Date().toISOString(), summary: `launch failed: ${msg}`, launchFailed: true, ...labelsSettled, ...(why === "labels" ? { labelStepFailed: "edit" as const } : {}) };
    Object.assign(job, failed);
    updateJob(job.id, (j) => void Object.assign(j, failed));
    try {
      if (l.issue) io.editLabels(repo.slug, l.issue, [], ["agent:working"]);
    } catch (e2) {
      log(`launch of ${job.id}: label cleanup failed: ${(e2 as Error).message}`);
    }
    log(`launch of ${job.id} failed: ${msg}`);
    return why === "refused" ? "webhook-refused" : "failed";
  };

  let res: Response;
  try {
    // A follow-up clears agent:review in the same edit, so the digest stops listing the issue as waiting for the owner.
    if (l.issue) io.editLabels(repo.slug, l.issue, ["agent:working"], l.followUp ? ["agent:review"] : []);
  } catch (e) {
    return fail(scrubUrls((e as Error).message, webhook), "labels");
  }
  // Before the POST, after which a worker writes to the record too. Only the launch-failing fault reads it, so a write
  // that fails doesn't stop the launch: the record then just says nothing about labels.
  try {
    if (l.issue) updateJob(job.id, (j) => void Object.assign(j, labelsSettled));
  } catch (e) {
    log(`launch of ${job.id}: couldn't record that its label edit went through: ${(e as Error).message}`);
  }
  try {
    res = await io.fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ job_id: job.id }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    const msg = scrubUrls((e as Error).message, webhook);
    recordWebhookFailure(state, webhook, null, msg);
    if (neverSent(e)) return fail(msg, "refused");
    // The POST may have reached T3, and its worker may already have claimed the job with `job brief`. Leave the job
    // and its label as they are: if no thread started, the reaper's launch timeout stalls it, without counting an attempt.
    takePlanTurn();
    const onDisk = loadJob(job.id);
    log(`launch of ${job.id}: no answer from the webhook (${msg}); ${onDisk?.status === "launched" ? "left launched for the reaper in case its thread never started" : `its worker already claimed it (${onDisk?.status ?? "gone"})`}`);
    return "webhook-unsure";
  }
  if (!res.ok) {
    const reason = webhookReason(await res.text().catch(() => ""));
    recordWebhookFailure(state, webhook, res.status, reason);
    return fail(`webhook HTTP ${res.status}${reason ? `: ${reason}` : ""}`, "refused");
  }
  takePlanTurn();
  delete state.webhookError;
  log(`launched ${job.id} (${l.reason})`);
  return "launched";
}

/** What reaping talks to outside the pump: GitHub labels and comments, and the job's worktrees. Tests swap these out. */
export type ReapIO = {
  editLabels: typeof editLabels;
  comment: typeof comment;
  removeWorkspace: typeof removeWorkspace;
  /** The job records reaping starts from (default listJobs). Tests pass an out-of-date copy to stand in for a writer racing the reaper. */
  listJobs?: () => Job[];
};
const realReapIO: ReapIO = { editLabels, comment, removeWorkspace };

/**
 * Why an active job counts as stalled at `now`, or null while it's inside its limits (or not active). Its silence counts
 * from `resumed` at the earliest (pumpResumed). Also the overview's definition of a stale job.
 */
export function stallReason(job: Job, cfg: Config, now: number, resumed: number): string | null {
  // A plan job waiting on its council can't beat; council-check gave it a lease.
  const hb = Math.max(Date.parse(job.heartbeatAt ?? job.startedAt ?? job.createdAt), job.councilUntil ? Date.parse(job.councilUntil) : 0, resumed);
  if (job.status === "launched" && now - Math.max(Date.parse(job.createdAt), resumed) > cfg.launchTimeoutMinutes * 60_000)
    return `its thread never started within ${cfg.launchTimeoutMinutes} min`;
  if (job.status === "running" && now - hb > cfg.staleMinutes * 60_000)
    return `no heartbeat for ${cfg.staleMinutes} min${job.councilUntil ? "; its council members may still be running" : ""}`;
  return null;
}

/**
 * Mark jobs whose thread never started or stopped heartbeating as stalled, and free their issues. One that never started
 * uses nothing up, since neither its issue nor its repo can be the cause: no attempt, agent:needs-human or comment, no
 * plan cooldown, and its slot of the daily plan cap comes back. What bounds those launches is the backoff in
 * src/startstreak.ts, and the workers-not-starting fault tells the owner.
 */
export function reap(cfg: Config, state: State, now: number, io: ReapIO = realReapIO) {
  const resumed = pumpResumed(state, now);
  for (const listed of (io.listJobs ?? listJobs)().filter((j) => ACTIVE.includes(j.status) && stallReason(j, cfg, now, resumed))) {
    // Stall it only if the fresh record still qualifies: a beat or a finish that landed since listJobs() wins.
    // Set inside the callback, which TS doesn't follow: the cast keeps it from narrowing to null.
    let reason = null as string | null;
    const job = updateJob(listed.id, (j) => {
      reason = stallReason(j, cfg, now, resumed);
      if (!reason) return false;
      Object.assign(j, { status: "stalled", finishedAt: new Date(now).toISOString(), summary: reason });
    });
    if (!job || !reason) continue;
    try {
      io.removeWorkspace(job);
    } catch (e) {
      // The pump's sweep retries it every tick, and reports it if it stays stuck.
      log(`reap ${job.id}: workspace removal failed: ${(e as Error).message}`);
    }
    if (neverStarted(job)) {
      if (job.mode === "plan") {
        const day = dayKey(new Date(job.createdAt));
        if (state.plansByDay[day]! > 0) state.plansByDay[day]!--;
      }
      try {
        if (job.issue) io.editLabels(job.repo, job.issue, [], ["agent:working"]);
      } catch (e) {
        log(`reap ${job.id}: label update failed: ${(e as Error).message}`);
      }
      log(`reaped ${job.id}: ${reason}; not counted as an attempt`);
      continue;
    }
    if (job.mode === "plan") repoState(state, job.repo).cooldownUntil = new Date(now + cfg.planCooldownHours * 3_600_000).toISOString();
    if (job.issue) {
      const fails = failedAttempts(listJobs(), job.repo, job.issue);
      try {
        if (fails >= cfg.maxAttempts) {
          io.editLabels(job.repo, job.issue, ["agent:needs-human"], ["agent:working"]);
          io.comment(job.repo, job.issue, `🤖 Agent job \`${job.id}\` stalled (${reason}). That was attempt ${fails} of ${cfg.maxAttempts}, so the pipeline has stopped retrying. Remove \`agent:needs-human\` to let it try again.`);
        } else {
          io.editLabels(job.repo, job.issue, [], ["agent:working"]);
          io.comment(job.repo, job.issue, `🤖 Agent job \`${job.id}\` stalled (${reason}). It will be retried.`);
        }
      } catch (e) {
        log(`reap ${job.id}: label update failed: ${(e as Error).message}`);
      }
    }
    log(`reaped ${job.id}: ${reason}`);
  }
}
