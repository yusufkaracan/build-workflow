import type { QuotaState } from "./quota";
import type { ClaudeLoginState } from "./claudelogin";
import { homedir } from "node:os";
import { basename } from "node:path";
import { behindText, LIVE_CHECKOUT_BEHIND_HOURS, liveCheckoutStale, type LiveCheckoutState } from "./livecheckout";
import { pendingRetry, recheckNote, retryNote, short, type SelfUpdateState } from "./selfupdate";
import { startStreak } from "./startstreak";
import { neverStarted } from "./store";
import { T3_SCHEDULE_PROBLEMS, T3_SCHEDULE_TITLES, T3_SCHEDULES, type T3ScheduleProblem, type T3ScheduleTitle } from "./t3schedules";
import type { CodexReviewFailure, DecisionFailure, Job, RepoInfo, State, StuckWorktree, TickFailure, UpkeepCheck, UpkeepFailure } from "./store";

/**
 * Faults of the pipeline itself, as opposed to the per-repo "Needs you" items in `src/attention.ts`.
 * One definition, shared by `agentctl digest` and `agentctl overview --json`, so the two can't drift:
 *  - pump-not-ticking: status.json hasn't been written for 3 timer intervals (the digest runs from T3, not the pump)
 *  - tick-failing:     the pump's ticks keep throwing (a GitHub rate limit, an expired `gh` login, an outage): 3 in a
 *                      row, or for PUMP_STALE_MINUTES. While they're recent it stands in for pump-not-ticking
 *  - claude-login:     this machine's Claude sign-in has ended, so no worker can run and launches are held; a warning
 *                      from CLAUDE_LOGIN_WARN_HOURS before its end. A new `claude auth login` clears it
 *  - quota-unknown:    the quota feed has read `unknown` for an hour, so the pump runs one worker and plans nothing
 *  - workers-not-starting: no worker claimed any of the last NOT_STARTING_THRESHOLD or more launches (T3 took them, or
 *                      didn't answer), so the pump launches one probe at a time, up to 2h apart (src/startstreak.ts). A
 *                      later launch that a worker claims clears it
 *  - repeated-stalls:  the reaper stalled 2+ jobs in the window that a worker had started, which usually means a broken
 *                      worker setup. Those that never started belong to workers-not-starting
 *  - leftover-worktrees: a finished job's worktree has resisted deletion for an hour (root-owned files, usually)
 *  - self-update:      the live checkout's self-update failed and holds launches, was skipped (uncommitted changes,
 *                      diverged history), or has held launches for SELF_UPDATE_HOLD_MINUTES waiting for jobs to finish;
 *                      a warning (severity "warn") while one that failed for an outside reason waits for its retry;
 *                      with self-update off, while a record of an interrupted update or a failed rollback is kept
 *  - decision-unrecorded: an owner answer on a decision issue failed to record DECISION_FAILURES_THRESHOLD times, or for
 *                      DECISION_FAILURE_MINUTES; one per decision issue
 *  - codex-review-failing: CODEX_REVIEW_FAILURES_THRESHOLD workers' Codex reviews in a row failed (CLIProxyAPI down, a
 *                      retired model, an expired Codex login), so no cross-provider review happens; a success clears it
 *  - live-checkout-behind: with self-update off, the checkout the pipeline runs from has been behind its origin's default
 *                      branch for LIVE_CHECKOUT_BEHIND_HOURS, so merged code isn't running; a pull clears it
 *  - repo-lookup-failing: `gh repo view` has failed for a repo for REPO_LOOKUP_FAILING_MINUTES (src/repos.ts keeps its
 *                      last good entry meanwhile, or none if it never had one); a warning, a successful view clears it
 *  - upkeep-failing:   the pump's umbrella or Roadmap check has kept failing for a repo for UPKEEP_FAILING_HOURS, at least
 *                      UPKEEP_FAILURES_THRESHOLD times; one per check, a warning. A pass where it works clears it
 *  - launch-failing:   a repo's last LAUNCH_FAILURES_THRESHOLD or more launches in the window all failed on GitHub labels,
 *                      so no worker starts and the attempt cap never stops it; one per repo. A later launch there that
 *                      gets past its label step clears it. Webhook refusals have their own banner and don't count
 *  - digest-overdue:   no default `agentctl digest` has run for DIGEST_OVERDUE_HOURS (T3 skips a run for good when the
 *                      machine is off at that moment); a warning, the next one clears it. The digest itself leaves it
 *                      out and says which time it covers instead
 *  - t3-schedule:      one of T3's two pipeline schedules is missing, switched off, of the wrong type or has another prompt
 *                      than this checkout's t3/ file, so a merged prompt change isn't live (src/t3schedules.ts); a
 *                      warning, cleared by the pass that finds them in line
 * Pure: plain inputs and an injected `now`, no IO.
 */
export type PipelineFaultKind = "pump-not-ticking" | "tick-failing" | "claude-login" | "quota-unknown" | "workers-not-starting" | "repeated-stalls" | "leftover-worktrees" | "self-update" | "decision-unrecorded" | "codex-review-failing" | "live-checkout-behind" | "repo-lookup-failing" | "upkeep-failing" | "launch-failing" | "digest-overdue" | "t3-schedule";

export type PipelineFault = {
  kind: PipelineFaultKind;
  title: string;
  detail: string;
  /** The exact thing the owner should do. */
  action: string;
  /** ISO time the fault started, when known. */
  since?: string;
  /** "warn" for a fault that doesn't stop the pipeline and may clear on its own; absent for the rest. */
  severity?: "warn";
};

/** agent-pump.timer's OnUnitActiveSec (systemd/agent-pump.timer). */
export const PUMP_INTERVAL_MINUTES = 10;
/** The pump counts as not ticking once its last status is older than this. */
export const PUMP_STALE_MINUTES = 3 * PUMP_INTERVAL_MINUTES;
/** This many tick passes in a row must have thrown before it's a fault (or they must have gone on PUMP_STALE_MINUTES). */
export const TICK_FAILURES_THRESHOLD = 3;
/** The longest error text a tick failure keeps. */
export const TICK_ERROR_MAX = 300;
/** The Claude sign-in's end is announced this long before it. */
export const CLAUDE_LOGIN_WARN_HOURS = 72;
/** The quota feed must have read `unknown` this long before it's a fault: one failed fetch isn't. */
export const QUOTA_UNKNOWN_MINUTES = 60;
/** This many launches in a row whose worker never started make a fault. */
export const NOT_STARTING_THRESHOLD = 2;
/** This many stalled jobs within the window make a fault. */
export const STALLS_THRESHOLD = 2;
/** The window stalls are counted in when the caller doesn't give one (the digest's default). */
export const STALLS_WINDOW_HOURS = 24;
/** A worktree the sweep can't delete must have stayed stuck this long before it's a fault. */
export const LEFTOVER_WORKTREE_MINUTES = 60;
/** A self-update hold waiting for jobs to finish becomes a fault after this long. */
export const SELF_UPDATE_HOLD_MINUTES = 180;
/** An owner answer that failed to record is retried at most this often (src/decisions.ts syncAnswers). */
export const DECISION_RETRY_MINUTES = 30;
/** This many failed attempts to record an answer make a fault (or failures that have gone on DECISION_FAILURE_MINUTES). */
export const DECISION_FAILURES_THRESHOLD = 2;
export const DECISION_FAILURE_MINUTES = 30;
/** This many Codex reviews in a row must have failed before it's a fault: reviews are infrequent, and one can fail on its own. */
export const CODEX_REVIEW_FAILURES_THRESHOLD = 2;
/** A repo's `gh repo view` must have kept failing this long before it's a fault: the scan retries every ~10 min. */
export const REPO_LOOKUP_FAILING_MINUTES = 60;
/** An umbrella or Roadmap check must have kept failing for a repo this long before it's a fault. */
export const UPKEEP_FAILING_HOURS = 3;
/** And this many times: after one failure and a night switched off, the hours alone would say it "keeps" failing. */
export const UPKEEP_FAILURES_THRESHOLD = 3;
/** This many launches in a row in one repo must have failed on GitHub labels before it's a fault. */
export const LAUNCH_FAILURES_THRESHOLD = 3;
/** The daily digest is overdue once the last one is older than this: 24h, plus room for a clock change and a slow start. */
export const DIGEST_OVERDUE_HOURS = 26;

export type FaultInput = {
  now: number;
  /** status.json's `at`: when the pump last finished a tick. */
  statusAt?: string | null;
  /** state.json's `claudeLogin` (src/claudelogin.ts trackClaudeLogin). */
  claudeLogin?: ClaudeLoginState;
  /** state.json's `quotaUnknownSince` (trackQuotaUnknown). */
  quotaUnknownSince?: string;
  /** Why the last reading was unknown (status.json's quota.detail), if the pump recorded it. */
  quotaDetail?: string;
  jobs: Job[];
  /** How far back stalled jobs and failed launches count. Default STALLS_WINDOW_HOURS. */
  windowHours?: number;
  /** The exact start of that window, when `windowHours` is only its rounded length (the digest's). Default `windowHours` ago. */
  windowStart?: number;
  /** state.json's `stuckWorktrees` (trackStuckWorktrees). */
  stuckWorktrees?: StuckWorktree[];
  /** The home folder shown as `~` in the fix command. Default os.homedir(). */
  home?: string;
  /**
   * state.json's `selfUpdate` (src/selfupdate.ts). While `selfUpdate` is off the pump drops it, but for an interrupted
   * update or a failed rollback (unrecovered), kept without its hold until the owner clears it.
   */
  selfUpdate?: SelfUpdateState;
  /** state.json's `tickFailure` (trackTickFailure). */
  tickFailure?: TickFailure;
  /** state.json's `decisionFailures` (trackDecisionFailure), keyed "owner/repo#n". */
  decisionFailures?: Record<string, DecisionFailure>;
  /** state.json's `codexReview.failure` (trackCodexReview). */
  codexReviewFailure?: CodexReviewFailure;
  /** state.json's `liveCheckout` (src/livecheckout.ts). The pump drops it while `selfUpdate` is on. */
  liveCheckout?: LiveCheckoutState;
  /** state.json's `repoCache.repos` (src/repos.ts): entries with `lookupFailedSince` are failing their `gh repo view`. */
  repos?: RepoInfo[];
  /** state.json's `upkeepFailures` (trackUpkeep). */
  upkeepFailures?: State["upkeepFailures"];
  /** state.json's `digest`. */
  digest?: State["digest"];
  /** state.json's `t3Schedules` (src/t3schedules.ts trackT3Schedules). */
  t3Schedules?: State["t3Schedules"];
  /** Repos out of scope now (the config's exclude list): nothing there will ever clear a launch-failing or upkeep-failing fault. */
  excluded?: (repo: string) => boolean;
};

const MIN = 60_000;
const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
/** A path for a shell command: under the home folder as `~/…`, so no home path is shown; otherwise as it is. Quoted when needed. */
export function shellPath(path: string, home = homedir()): string {
  const h = home.replace(/\/+$/, "");
  return h && path.startsWith(`${h}/`) ? `~/${shq(path.slice(h.length + 1))}` : shq(path);
}
const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const ago = (ms: number) => (ms >= 120 * MIN ? `${Math.floor(ms / (60 * MIN))}h` : `${Math.floor(ms / MIN)} min`);
/** Keep URLs (the quota feed's, a webhook's) out of what the digest and the dashboard show. */
const clean = (s: string, max = 200) => s.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").replace(/\s+/g, " ").trim().slice(0, max);

export function pipelineFaults(inp: FaultInput): PipelineFault[] {
  const out: PipelineFault[] = [];
  const { now } = inp;

  const tf = inp.tickFailure;
  const tfSince = tf ? Date.parse(tf.since) : NaN;
  const tfLast = tf ? Date.parse(tf.lastAt) : NaN;
  const tickFailing = !!tf && Number.isFinite(tfSince) && (tf.count >= TICK_FAILURES_THRESHOLD || now - tfSince >= PUMP_STALE_MINUTES * MIN);
  // The timer runs and its ticks fail: "check the timer" would mislead. Once the failures are old too, the timer may be dead.
  const failingNow = tickFailing && Number.isFinite(tfLast) && now - tfLast <= PUMP_STALE_MINUTES * MIN;

  const at = inp.statusAt ? Date.parse(inp.statusAt) : NaN;
  if (!failingNow && (!Number.isFinite(at) || now - at > PUMP_STALE_MINUTES * MIN)) {
    out.push({
      kind: "pump-not-ticking",
      title: "The pump isn't ticking",
      detail: Number.isFinite(at)
        ? `Its last run finished ${ago(now - at)} ago (${utc(inp.statusAt!)}); it should run every ${PUMP_INTERVAL_MINUTES} min, so no jobs are launched or reaped`
        : "It has no recorded run (no status.json), so no jobs are launched or reaped",
      action: "Check `systemctl --user status agent-pump.timer` and `~/.agent-workflow/logs/pump.log`",
      ...(Number.isFinite(at) ? { since: inp.statusAt! } : {}),
    });
  }

  if (tickFailing) {
    const error = clean(tf!.error, TICK_ERROR_MAX);
    out.push({
      kind: "tick-failing",
      title: "The pump's ticks are failing",
      detail: `${tf!.count} tick(s) in a row failed since ${utc(tf!.since)}, the last at ${utc(tf!.lastAt)}: ${error || "no error recorded"}; meanwhile no jobs are launched`,
      action: tickFailureAction(error),
      since: tf!.since,
    });
  }

  const cl = inp.claudeLogin;
  const loginEnd = cl ? Date.parse(cl.endsAt) : NaN;
  if (loginEnd <= now) {
    const { heldSince, notHeld } = cl!;
    out.push({
      kind: "claude-login",
      title: `This machine's Claude sign-in has ended${heldSince ? ", and launches are held" : ""}`,
      detail: `Ended ${utc(cl!.endsAt)}; `
        + (heldSince ? `launches have been held since ${utc(heldSince)}, because no Claude worker can run without it`
          : notHeld === "off" ? "launches go on, since claudeLoginHold is false, but workers that use this sign-in can't run"
          : notHeld === "unread" ? "that's from an earlier reading: the last `claude auth status` couldn't be read, so launches aren't held"
          : "the pump holds launches from its next run"),
      action: "Run `claude auth login` on this machine",
      since: cl!.endsAt,
    });
  } else if (loginEnd - now <= CLAUDE_LOGIN_WARN_HOURS * 60 * MIN) {
    out.push({
      kind: "claude-login",
      title: `This machine's Claude sign-in ends ${utc(cl!.endsAt)}`,
      detail: `That's in ${ago(loginEnd - now)}; after it no Claude worker can run`
        + (cl!.notHeld === "off" ? ", and launches go on, since claudeLoginHold is false" : ", so the pump holds launches until there's a new sign-in"),
      action: "Run `claude auth login` on this machine",
      severity: "warn",
    });
  }

  const unknownAt = inp.quotaUnknownSince ? Date.parse(inp.quotaUnknownSince) : NaN;
  if (Number.isFinite(unknownAt) && now - unknownAt >= QUOTA_UNKNOWN_MINUTES * MIN) {
    out.push({
      kind: "quota-unknown",
      title: "The quota feed has been unknown for over an hour",
      detail: `Unknown since ${utc(inp.quotaUnknownSince!)}${inp.quotaDetail ? ` (${clean(inp.quotaDetail)})` : ""}; meanwhile the pump runs at most one worker and plans no new improvements`,
      action: "Check that ai-quota-dashboard is running and its Claude reading is fresh",
      since: inp.quotaUnknownSince!,
    });
  }

  const streak = startStreak(inp.jobs, now);
  if (streak && streak.count >= NOT_STARTING_THRESHOLD) {
    out.push({
      kind: "workers-not-starting",
      title: `The last ${streak.count} launches never started a worker in T3`,
      detail: `None of the ${streak.count} launches since ${utc(streak.since)} started a worker; they don't count as attempts, and the pump now launches one job at a time as a probe; `
        + (streak.waiting ? "one is out now, waiting for its worker to start"
          : streak.probeAt > now ? `the next is due at ${utc(new Date(streak.probeAt).toISOString())}`
          : "the next goes out on the next run that has a job to launch"),
      action: "Open the newest \"Agent job\" thread in T3 to see why it didn't start; if its model is gone or there is no such thread, recreate the webhook with `t3/recreate-agent-job.md`",
      since: streak.since,
    });
  }

  const from = inp.windowStart ?? now - (inp.windowHours ?? STALLS_WINDOW_HOURS) * 60 * MIN;
  const stalled = inp.jobs
    .filter((j) => j.status === "stalled" && !neverStarted(j) && j.finishedAt && Date.parse(j.finishedAt) >= from)
    .sort((a, b) => a.finishedAt!.localeCompare(b.finishedAt!));
  if (stalled.length >= STALLS_THRESHOLD) {
    out.push({
      kind: "repeated-stalls",
      title: `${stalled.length} jobs stalled in the last ${inp.windowHours ?? STALLS_WINDOW_HOURS}h`,
      detail: stalled.slice(-5).map((j) => `${j.id} (${j.repo}${j.issue ? `#${j.issue}` : ""}): ${clean(j.summary ?? "no reason recorded", 120)}`).join("; ")
        + (stalled.length > 5 ? `; and ${stalled.length - 5} earlier` : ""),
      action: "Open one of their T3 threads to see why the worker stopped (T3 down, a usage limit, or a crash)",
      since: stalled[0].finishedAt!,
    });
  }

  const stuck = (inp.stuckWorktrees ?? [])
    .filter((w) => Number.isFinite(Date.parse(w.since)) && now - Date.parse(w.since) >= LEFTOVER_WORKTREE_MINUTES * MIN)
    .sort((a, b) => a.since.localeCompare(b.since));
  if (stuck.length) {
    // The recorded path, so a custom AGENT_HOME gets the right command.
    const dirs = stuck.map((w) => shellPath(w.path, inp.home));
    out.push({
      kind: "leftover-worktrees",
      title: stuck.length === 1 ? "A finished job's worktree can't be deleted" : `${stuck.length} finished jobs' worktrees can't be deleted`,
      detail: `${stuck.slice(0, 5).map((w) => `${w.jobId}${basename(w.path) === `${w.jobId}-sync` ? " (stack sync)" : ""}: ${clean(w.error, 60)}`).join("; ")}`
        + `${stuck.length > 5 ? `; and ${stuck.length - 5} more` : ""}; the pump retries every tick, since ${utc(stuck[0].since)}`,
      action: `Run \`sudo chown -R "$USER" ${dirs.join(" ")}\`; the next tick removes ${stuck.length === 1 ? "it" : "them"}`,
      since: stuck[0].since,
    });
  }

  const su = inp.selfUpdate;
  if (su?.failed && su.target === su.failed.target && !pendingRetry(su.failed)) {
    const f = su.failed;
    out.push({
      kind: "self-update",
      title: "A self-update of the live checkout failed, and launches are held",
      detail: `self-update to ${short(f.target)} failed at ${f.step}; ${f.rollbackError ? `rollback FAILED (${clean(f.rollbackError, 120)})` : `rolled back to ${short(f.from)}`}; launches held${f.detail ? `. ${clean(f.detail, 200)}` : ""}`,
      action: f.rollbackError
        ? "Put the checkout the pipeline runs from back on a working commit by hand, then run `agentctl self-update --clear`"
        : recheckNote(f)
          ? `Nothing yet if it was a passing outage: it's ${recheckNote(f)}. Otherwise fix the cause shown on the default branch (a newer commit is tried automatically), or run \`agentctl self-update --clear\` to launch on the current code`
          : "Fix it on the default branch (a newer commit is tried automatically), or run `agentctl self-update --clear` to launch on the current code",
      since: su.since ?? f.at,
    });
  } else if (!su?.target && (su?.updating || su?.failed?.rollbackError)) {
    // Kept while `selfUpdate` is off (unrecovered): nothing is held, but the checkout may not be what it seems. With it
    // on, a record like this always has its hold (`target`), so it's covered above or below.
    const f = su.failed;
    out.push({
      kind: "self-update",
      title: su.updating
        ? "A self-update of the live checkout was interrupted before self-update was turned off"
        : "A self-update's rollback didn't complete before self-update was turned off",
      detail: su.updating
        ? `The update to ${short(su.updating.to)} from ${short(su.updating.from)} started at ${utc(su.updating.at)} and never finished, so the checkout the pipeline runs from may be half-updated; launches go on, since selfUpdate is off`
        : `self-update to ${short(f!.target)} failed at ${f!.step}; rollback to ${short(f!.from)} FAILED (${clean(f!.rollbackError!, 120)}); launches go on, since selfUpdate is off`,
      action: "Check the checkout the pipeline runs from (its commit, `git status`, and `bun install` if bun.lock changed), then run `agentctl self-update --clear`",
      since: su.updating?.at ?? f!.at,
    });
  } else if (!su?.target && pendingRetry(su?.failed) && su?.skipped?.reason !== "dirty") {
    // A due retry that met uncommitted changes falls through to the dirty-checkout fault below, with its fix.
    const f = su!.failed!;
    out.push({
      kind: "self-update",
      title: "A self-update of the live checkout failed for an outside reason and will be retried; launches continue",
      detail: `${retryNote(f)}${f.detail ? `. ${clean(f.detail, 200)}` : ""}`,
      action: "Nothing yet if it was a passing outage; if it keeps failing, fix the cause shown, or run `agentctl self-update --clear` to stop retrying this commit",
      since: f.at,
      severity: "warn",
    });
  } else if (su?.target && su.since && Number.isFinite(Date.parse(su.since)) && now - Date.parse(su.since) >= SELF_UPDATE_HOLD_MINUTES * MIN) {
    out.push({
      kind: "self-update",
      title: `Launches have been held for a self-update for over ${SELF_UPDATE_HOLD_MINUTES / 60}h`,
      detail: `Waiting since ${utc(su.since)} to update the live checkout to ${short(su.target)}, which needs no jobs active and enough free memory`,
      action: "Check `agentctl status` for what it's waiting on, or run `agentctl self-update --clear` to launch on the current code",
      since: su.since,
    });
  } else if (!su?.target && (su?.skipped?.reason === "dirty" || su?.skipped?.reason === "diverged")) {
    out.push({
      kind: "self-update",
      title: "The live checkout wasn't updated",
      detail: clean(su.skipped.detail),
      action: su.skipped.reason === "dirty"
        ? "Commit or discard the tracked changes in the checkout the pipeline runs from; the next tick updates it"
        : "Bring the checkout the pipeline runs from back onto its default branch on origin by hand: it can't fast-forward",
      since: su.skipped.at,
    });
  }

  const unrecorded = Object.entries(inp.decisionFailures ?? {})
    .filter(([, f]) => Number.isFinite(Date.parse(f.since)) && (f.count >= DECISION_FAILURES_THRESHOLD || now - Date.parse(f.since) >= DECISION_FAILURE_MINUTES * MIN))
    .sort(([, a], [, b]) => a.since.localeCompare(b.since));
  for (const [ref, f] of unrecorded) {
    out.push({
      kind: "decision-unrecorded",
      title: `Your answer on decision ${ref} isn't recorded`,
      detail: `${f.count} attempt(s) to record it failed since ${utc(f.since)}, the last at ${utc(f.lastAt)}; the pump retries every ${DECISION_RETRY_MINUTES} min, and meanwhile its repo gets no turn for it`,
      action: `Record it by hand with \`agentctl decide ${ref} "<your answer>"\` (last error: ${clean(f.error, TICK_ERROR_MAX) || "none recorded"})`,
      since: f.since,
    });
  }

  const cr = inp.codexReviewFailure;
  if (cr && cr.count >= CODEX_REVIEW_FAILURES_THRESHOLD && Number.isFinite(Date.parse(cr.since))) {
    const error = clean(cr.error ?? "", TICK_ERROR_MAX);
    out.push({
      kind: "codex-review-failing",
      title: "Codex reviews keep failing",
      detail: `${cr.count} Codex review(s) in a row failed since ${utc(cr.since)}, the last at ${utc(cr.lastAt)} (exit ${cr.exit}${cr.viaProxy ? ", via CLIProxyAPI" : ""}): ${error || "no error recorded"}; meanwhile workers fall back to a reviewer subagent, so no cross-provider review happens`,
      action: codexReviewAction({ ...cr, error }),
      since: cr.since,
    });
  }

  // Not alongside a self-update record: that exists while `selfUpdate` is on, which covers the checkout itself, or, while
  // it's off, as a kept interrupted update or failed rollback, whose own fault already says to check the checkout.
  const lc = inp.liveCheckout;
  if (!su && lc && liveCheckoutStale(lc, now)) {
    const dir = shellPath(lc.path, inp.home);
    // Named in full, so it pulls origin's default branch whatever the checkout's branch tracks (or if it tracks nothing).
    const pull = `\`git -C ${dir} pull --ff-only origin ${shq(lc.defaultBranch ?? "main")}\``;
    const files = lc.dirtyFiles ?? (lc.dirty ? 1 : 0);
    out.push({
      kind: "live-checkout-behind",
      title: `The pipeline is running code ${behindText(lc)}`,
      detail: `Behind since ${utc(lc.behindSince!)} (over ${LIVE_CHECKOUT_BEHIND_HOURS}h): the live checkout is at ${lc.head ? short(lc.head) : "?"}, origin/${lc.defaultBranch ?? "?"} at ${lc.target ? short(lc.target) : "?"}, so what was merged since isn't running`
        + `${lc.behind ? "" : `; origin's tip isn't fetched into the checkout yet, so whether it can fast-forward (rather than having diverged) is unknown`}`
        + `${files ? `; ${files} file(s) with uncommitted changes in the checkout` : ""}${lc.error ? `; the last check failed (${clean(lc.error, 120)}), so this is an earlier reading` : ""}`,
      action: files
        ? `Commit or set aside the uncommitted changes in ${dir} first, then pull (${pull})`
        : `Run ${pull}, or set \`"selfUpdate": true\` in ~/.agent-workflow/config.json`,
      since: lc.behindSince!,
    });
  }

  const failing = (inp.repos ?? [])
    .filter((r) => r.lookupFailedSince && Number.isFinite(Date.parse(r.lookupFailedSince)) && now - Date.parse(r.lookupFailedSince) >= REPO_LOOKUP_FAILING_MINUTES * MIN)
    .sort((a, b) => a.lookupFailedSince!.localeCompare(b.lookupFailedSince!));
  if (failing.length) {
    const kept = (r: RepoInfo) => (r.eligible
      ? "its last good entry is kept"
      : r.reason?.startsWith("gh repo view failed") ? "never looked up successfully, so it gets no jobs" : `its last entry is kept: ${clean(r.reason ?? "", 60)}`);
    out.push({
      kind: "repo-lookup-failing",
      title: failing.length === 1 ? `GitHub lookups of ${failing[0].slug} keep failing` : `GitHub lookups of ${failing.length} repos keep failing`,
      detail: failing.slice(0, 5).map((r) => `${r.slug} since ${utc(r.lookupFailedSince!)} (${kept(r)}): ${clean(r.lookupError ?? "", 120) || "no error recorded"}`).join("; ")
        + `${failing.length > 5 ? `; and ${failing.length - 5} more` : ""}; the pump retries every ~${PUMP_INTERVAL_MINUTES} min`,
      action: `Run \`gh auth status\`, then \`gh repo view ${shq(failing[0].slug)}\` to see the error`,
      since: failing[0].lookupFailedSince!,
      severity: "warn",
    });
  }

  for (const [check, { name, meanwhile }] of Object.entries(UPKEEP) as [UpkeepCheck, (typeof UPKEEP)[UpkeepCheck]][]) {
    const failing = Object.entries(inp.upkeepFailures?.[check] ?? {})
      .filter(([repo, f]) => f.count >= UPKEEP_FAILURES_THRESHOLD && now - Date.parse(f.since) >= UPKEEP_FAILING_HOURS * 60 * MIN && !inp.excluded?.(repo))
      .sort(([, a], [, b]) => a.since.localeCompare(b.since));
    if (!failing.length) continue;
    const [repo, first] = failing[0]!;
    out.push({
      kind: "upkeep-failing",
      title: `${name} for ${failing.length === 1 ? repo : `${failing.length} repos`} keeps failing`,
      detail: failing.slice(0, 5).map(([r, f]) => `${r} since ${utc(f.since)} (${f.count} times, the last at ${utc(f.lastAt)}): ${clean(f.error, 160) || "no error recorded"}`).join("; ")
        + `${failing.length > 5 ? `; and ${failing.length - 5} more` : ""}; the pump retries every tick, and meanwhile ${meanwhile}`,
      action: tickFailureAction(first.error),
      since: first.since,
      severity: "warn",
    });
  }

  for (const { repo, failed } of labelFailureStreaks(inp.jobs, from)) {
    if (failed.length < LAUNCH_FAILURES_THRESHOLD || inp.excluded?.(repo)) continue;
    const first = failed.at(-1)!;
    // The summary is already without URLs; firstErrorLine also takes out anything that looks like a credential.
    const error = firstErrorLine((failed[0].summary ?? "").replace(/^launch failed: /, ""));
    out.push({
      kind: "launch-failing",
      title: `Launches in ${repo} keep failing on GitHub labels`,
      detail: `${failed.length} launches in a row failed since ${utc(endedAt(first))}, the last at ${utc(endedAt(failed[0]))}: ${error || "no error recorded"}; no worker started, so none of them counts as an attempt and the pump keeps trying`,
      action: /'agent:[\w-]+' not found/.test(error)
        ? `Run \`agentctl labels ${shq(repo)}\`: the repo is missing a pipeline label`
        : tickFailureAction(error),
      since: endedAt(first),
    });
  }

  const schedules = scheduleProblems(inp.t3Schedules);
  if (schedules.length) {
    out.push({
      kind: "t3-schedule",
      title: `T3's schedules don't match the repo: ${schedules.map((s) => `${s.title} (${s.problems.join(", ")})`).join("; ")}`,
      detail: schedules.map((s) => `${s.title}: ${s.problems.map((p) => SCHEDULE_PROBLEM[p](s.title)).join(", and ")}`).join("; "),
      action: `Send the contents of \`t3/update-schedules.md\` to the control thread${schedules.some((s) => s.problems.includes("outdated prompt")) ? "; if you changed a prompt in T3 on purpose, set `\"t3ScheduleCheck\": false` in ~/.agent-workflow/config.json instead" : ""}`,
      since: schedules.map((s) => s.since).sort()[0]!,
      severity: "warn",
    });
  }

  const lastDigest = lastDigestAt(inp, now);
  const digestFrom = lastDigest ?? pastTime(inp.digest?.trackedSince, now);
  if (digestFrom !== null && now - digestFrom > DIGEST_OVERDUE_HOURS * 60 * MIN) {
    const since = new Date(digestFrom).toISOString();
    // The schedule itself is the cause then, and the t3-schedule fault above says so: don't send the owner to run it.
    const digestProblems = schedules.find((s) => s.title === "Agent digest")?.problems;
    const digestOff = digestProblems?.includes("missing") ? "missing" : digestProblems?.includes("disabled") ? "switched off" : null;
    out.push({
      kind: "digest-overdue",
      title: lastDigest !== null ? `The daily digest hasn't run for ${ago(now - digestFrom)}` : "No daily digest has run on this machine yet",
      detail: `${lastDigest !== null ? `The last one ran at ${utc(since)}` : `The pump has been looking for one since ${utc(since)}`}; `
        + (digestOff
          ? `T3's \`Agent digest\` schedule is ${digestOff}, so no digest will run until that's fixed`
          : "T3 skips a scheduled run for good when the machine is off at that time, and what needs you goes unreported until the next one"),
      action: digestOff
        ? "Run `agentctl digest` in a terminal for now, and fix the schedule with `t3/update-schedules.md`"
        : "Run the `Agent digest` schedule in T3 now (or `agentctl digest` in a terminal); if that schedule is gone, recreate it as in step 4 of `t3/control-thread-bootstrap.md`",
      since,
      severity: "warn",
    });
  }
  return out;
}

/** What each problem with a T3 schedule means, for the t3-schedule fault. */
const SCHEDULE_PROBLEM: Record<T3ScheduleProblem, (title: T3ScheduleTitle) => string> = {
  missing: () => "T3 has no schedule with this title, so it never runs",
  disabled: () => "it's switched off in T3, so it never runs",
  "wrong type": (t) => `its type in T3 isn't \`${T3_SCHEDULES[t].type}\``,
  "outdated prompt": (t) => `T3's copy of its prompt differs from \`${T3_SCHEDULES[t].prompt}\`; T3 made that copy when the schedule was created, so later changes to the file aren't live`,
};

/** The problems in state.t3Schedules, in a fixed order, leaving out anything that isn't a schedule, problem or time we know. */
function scheduleProblems(rec: State["t3Schedules"]): { title: T3ScheduleTitle; problems: T3ScheduleProblem[]; since: string }[] {
  return T3_SCHEDULE_TITLES.flatMap((title) => {
    const problems = T3_SCHEDULE_PROBLEMS.filter((p) => Number.isFinite(Date.parse(rec?.[title]?.[p] ?? "")));
    return problems.length ? [{ title, problems, since: problems.map((p) => rec![title]![p]!).sort()[0]! }] : [];
  });
}

/** A recorded ISO time in ms, or null when it's missing, malformed or in the future (the clock moved back). */
function pastTime(iso: unknown, now: number): number | null {
  const at = typeof iso === "string" ? Date.parse(iso) : NaN;
  return at <= now ? at : null;
}

/** When the last default `agentctl digest` ran, in ms since the epoch; null when state.json has no usable record of one. */
export const lastDigestAt = (state: Pick<State, "digest">, now: number): number | null => pastTime(state.digest?.lastAt, now);

/**
 * With no digest on record, note in state.digest when the pump first found none, so the digest-overdue fault counts from
 * there: an update raises no false warning, and a schedule that never runs is still noticed. Called once per pass.
 */
export function trackDigest(state: Pick<State, "digest">, now: number) {
  if (lastDigestAt(state, now) !== null || pastTime(state.digest?.trackedSince, now) !== null) return;
  const kept = typeof state.digest === "object" ? state.digest : {};
  state.digest = { ...kept, trackedSince: new Date(now).toISOString() };
}

/** The upkeep checks as the upkeep-failing fault names them, and what a lasting failure of each leaves undone. */
const UPKEEP: Record<UpkeepCheck, { name: string; meanwhile: string }> = {
  umbrella: {
    name: "The umbrella PR check",
    meanwhile: "the umbrella PR may miss stacked issues, and landed issues can stay open as agent:stacked, where they count toward the stack cap and can stop planning",
  },
  roadmap: { name: "The Roadmap check", meanwhile: "the vision issue's Roadmap badges and markers may be out of date" },
};

const endedAt = (j: Job) => j.finishedAt ?? j.createdAt;

/**
 * Per repo, its latest launches in a row that failed on GitHub labels (Job.labelStepFailed) since `from`, newest first;
 * repos whose latest launch got past its label step are left out. A plan launch has no issue to label, so one that went
 * through shows only that the repo's label setup works: it ends a run of failed setups, but not one of failed edits.
 * So does an issue's launch whose label edit has no outcome (Job.labelsPending).
 */
function labelFailureStreaks(jobs: Job[], from: number): { repo: string; failed: Job[] }[] {
  const byRepo = new Map<string, Job[]>();
  for (const j of jobs) {
    const k = j.repo.toLowerCase();
    byRepo.set(k, [...(byRepo.get(k) ?? []), j]);
  }
  const out: { repo: string; failed: Job[] }[] = [];
  for (const launches of byRepo.values()) {
    launches.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const failed: Job[] = [];
    let setupWorks = false;
    for (const j of launches) {
      if (!j.labelStepFailed) {
        if (j.issue && !j.labelsPending) break;
        setupWorks = true;
      } else if ((j.labelStepFailed === "setup" && setupWorks) || !(Date.parse(endedAt(j)) >= from)) break;
      else failed.push(j);
    }
    if (failed.length) out.push({ repo: failed[0].repo, failed });
  }
  return out.sort((a, b) => endedAt(a.failed.at(-1)!).localeCompare(endedAt(b.failed.at(-1)!)));
}

const CONNECTION_RE = /connection refused|ECONNREFUSED|ECONNRESET|failed to connect|error sending request|could not connect|connection (?:reset|closed)|stream disconnected|dns error|network is unreachable|no route to host/i;
const MODEL_RE = /\bmodel\b.*\b(?:not (?:found|supported|available)|does not exist|unknown|unsupported|invalid|retired|deprecated)|\b(?:unknown|unsupported|invalid) model|model_not_found|\b404\b/i;
const AUTH_RE = /\b401\b|\b403\b|unauthori[sz]ed|authenticat|not logged in|log ?in again|codex login|token (?:is )?(?:expired|invalid|revoked)|refresh token|invalid api key|incorrect api key/i;

/**
 * What to do about failing Codex reviews, by the last one: a timeout, CLIProxyAPI unreachable, a retired model, a login
 * that expired, a proxy that's up but failing, or anything else.
 */
function codexReviewAction(f: Pick<CodexReviewFailure, "exit" | "viaProxy" | "error">): string {
  const proxy = "Check CLIProxyAPI is running; `agentctl doctor` shows its line";
  if (f.exit === 124) return "The review timed out after `review.timeoutMinutes`; raise it in the machine config, or check Codex";
  if (f.exit === 127) return "The `codex` CLI isn't on the workers' PATH; install it or fix PATH";
  if (CONNECTION_RE.test(f.error)) return f.viaProxy ? proxy : "Codex couldn't reach its API; check this machine's network, then `codex login status`";
  if (MODEL_RE.test(f.error)) return "`review.codexModel` may be retired; set a current model in the machine config";
  if (AUTH_RE.test(f.error)) return f.viaProxy
    ? "CLIProxyAPI refused the request: check its key in `~/.agent-workflow/secrets/cliproxyapi-key` and that its accounts are still signed in; `agentctl doctor` shows its line"
    : "Run `codex login`";
  if (f.viaProxy) return proxy;
  return `Run \`codex review\` by hand in a checkout to see the whole error (last error: ${f.error || "none recorded"})`;
}

/** Secret-looking text Codex might echo besides the proxy key, each replaced whole with <redacted>. */
const SECRET_RES: [RegExp, string][] = [
  // A Cookie or Set-Cookie header: its whole value, every pair, up to the end of the line.
  [/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1<redacted>"],
  // `"access_token": "…"`, `api_key=…`, `Authorization: Bearer …`, `password: …`: keep the name, drop the value.
  [/\b([\w-]*(?:token|secret|passw(?:or)?d|api[_-]?key|apikey|authorization|credential|cookie)[\w-]*)(["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic)\s+)?[^\s"',;)\]}]+/gi, "$1$2<redacted>"],
  [/\b(Bearer|Basic)\s+[^\s"',;)\]}]+/gi, "$1 <redacted>"],
  // Prefixed API keys and tokens (OpenAI-style sk-, GitHub, Slack), and JWTs.
  [/\b(?:sk|pk|rk|cpk|ghp|gho|ghu|ghs|ghr|github_pat|xox[abprs])[-_][\w-]{8,}/g, "<redacted>"],
  [/\beyJ[\w-]{6,}\.[\w-]+(?:\.[\w-]+)?/g, "<redacted>"],
  // Any other long opaque run of letters and digits (32+ chars, both kinds).
  [/\b(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/-]{32,}={0,2}/g, "<redacted>"],
];

/** `output`'s non-empty lines, trimmed, with every secret in `secrets` and anything else credential-like (SECRET_RES) replaced. */
function redactedLines(output: string, secrets: (string | null | undefined)[] = []): string[] {
  let text = output;
  for (const sec of secrets) if (sec && sec.length >= 4) text = text.split(sec).join("<redacted>");
  for (const [re, to] of SECRET_RES) text = text.replace(re, to);
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** What a failed command keeps of its stderr: the first non-empty line, credentials redacted, URLs stripped, at most TICK_ERROR_MAX chars. */
export function firstErrorLine(output: string): string {
  return clean(redactedLines(output)[0] ?? "", TICK_ERROR_MAX);
}

/**
 * What a failed Codex review keeps of its output: the last line that reads like an error (else the last line). Every
 * secret in `secrets` (the CLIProxyAPI key) and anything else that looks like a credential (SECRET_RES) is replaced
 * before URLs are stripped and it's cut to TICK_ERROR_MAX chars, so no part of a secret is kept.
 */
export function codexReviewErrorText(output: string, secrets: (string | null | undefined)[] = []): string {
  const lines = redactedLines(output, secrets);
  const line = [...lines].reverse().find((l) => /error|fail|refused|denied|not found|unauthori|expired|timed? ?out/i.test(l)) ?? lines.at(-1) ?? "";
  return clean(line, TICK_ERROR_MAX);
}

export type CodexReviewOutcome = { ok: true } | { ok: false; exit: number; viaProxy: boolean; error: string };

/**
 * Record a Codex review's outcome in state.codexReview: a success sets `lastOkAt` and clears the failure; a failure keeps
 * `since` from the first in a row, counts up, and keeps the last exit, route and error (already cleaned with
 * codexReviewErrorText). A quota-unavailable review isn't an outcome: review() records nothing for it.
 */
export function trackCodexReview(state: Pick<State, "codexReview">, outcome: CodexReviewOutcome, now: number) {
  const at = new Date(now).toISOString();
  const cr = (state.codexReview ??= {});
  if (outcome.ok) {
    cr.lastOkAt = at;
    delete cr.failure;
    return;
  }
  const prev = cr.failure;
  cr.failure = { since: prev?.since ?? at, lastAt: at, count: (prev?.count ?? 0) + 1, exit: outcome.exit, viaProxy: outcome.viaProxy, error: outcome.error };
}

/** What to do about a failing tick, launches failing on labels or upkeep that keeps failing, by the error: a GitHub rate limit, a `gh` login problem, or anything else. */
function tickFailureAction(error: string): string {
  if (/rate limit/i.test(error)) return "GitHub is rate-limiting the pump's `gh` calls; it retries every tick, and this usually clears within minutes. If it doesn't, check `gh api rate_limit`";
  if (/\b401\b|authenticat|gh auth login|not logged in/i.test(error)) return "Run `gh auth status`, then `gh auth login` if its token is expired or revoked";
  return "See `~/.agent-workflow/logs/pump.log` for the failing step";
}

/**
 * Record a tick pass that threw in state.tickFailure: `since` stays from the first failure in a row, `count` goes up, and
 * the error is kept as its first line, URLs stripped, at most TICK_ERROR_MAX chars. The pump clears it when a pass completes.
 */
export function trackTickFailure(state: Pick<State, "tickFailure">, error: unknown, now: number) {
  const at = new Date(now).toISOString();
  const prev = state.tickFailure;
  state.tickFailure = { since: prev?.since ?? at, lastAt: at, count: (prev?.count ?? 0) + 1, error: tickErrorText(error) };
}

/** What a failed tick keeps of what it threw: the first line, URLs stripped, at most TICK_ERROR_MAX chars. */
export function tickErrorText(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return clean(msg.trim().split("\n")[0] ?? "", TICK_ERROR_MAX);
}

/** How an upkeep check tells the pump one repo's outcome: what failed, or null when the check worked for it. */
export type UpkeepReport = (repo: string, error: string | null) => void;

/**
 * Keep state.upkeepFailures[check] in step with one pass over `repos`, the eligible ones. A repo whose outcome is an
 * error gets an entry or keeps its own: `since` stays from the first failure, `count` goes up, and the error is cleaned
 * (firstErrorLine). One whose check worked loses its entry, as does one that's no longer in `repos`. A repo without an
 * outcome wasn't checked through, so its entry stays as it is.
 */
export function trackUpkeep(state: Pick<State, "upkeepFailures">, check: UpkeepCheck, repos: string[], outcomes: Map<string, string | null>, now: number) {
  const at = new Date(now).toISOString();
  const { [check]: prev = {}, ...others } = state.upkeepFailures ?? {};
  const next: Record<string, UpkeepFailure> = {};
  for (const repo of repos) {
    const error = outcomes.get(repo);
    const p = prev[repo];
    if (typeof error === "string") next[repo] = { since: p?.since ?? at, lastAt: at, count: (p?.count ?? 0) + 1, error: firstErrorLine(error) };
    else if (error === undefined && p) next[repo] = p;
  }
  const all = { ...others, ...(Object.keys(next).length ? { [check]: next } : {}) };
  if (Object.keys(all).length) state.upkeepFailures = all;
  else delete state.upkeepFailures;
}

/**
 * Record a failed attempt to record the owner's answer on decision issue `ref` ("owner/repo#n") in state.decisionFailures:
 * `since` stays from the first failure, `count` goes up, `lastAt` (which the retry waits on) moves to now, and the error is
 * kept like a tick failure's. syncAnswers drops the entry when the answer records, or the issue is gone or closed with nothing left to record.
 */
export function trackDecisionFailure(state: Pick<State, "decisionFailures">, ref: string, error: unknown, now: number) {
  const at = new Date(now).toISOString();
  const all = (state.decisionFailures ??= {});
  const prev = all[ref];
  all[ref] = { since: prev?.since ?? at, lastAt: at, count: (prev?.count ?? 0) + 1, error: tickErrorText(error) };
}

/**
 * Keep state.stuckWorktrees in step with the sweep: an entry per path it couldn't remove, keeping `since` while the
 * path stays stuck, and dropping paths it removed or no longer finds. Called once per tick that swept.
 */
export function trackStuckWorktrees(state: Pick<State, "stuckWorktrees">, failed: Omit<StuckWorktree, "since">[], now: number) {
  const prev = new Map((state.stuckWorktrees ?? []).map((w) => [w.path, w.since]));
  const next = failed.map((f) => ({ path: f.path, jobId: f.jobId, error: f.error, since: prev.get(f.path) ?? new Date(now).toISOString() }));
  if (next.length) state.stuckWorktrees = next;
  else delete state.stuckWorktrees;
}

/**
 * Keep state.quotaUnknownSince in step with the pump's quota reading: set when the reading turns unknown,
 * kept while it stays unknown, cleared by any successful reading. Called once per tick that read the quota.
 */
export function trackQuotaUnknown(state: Pick<State, "quotaUnknownSince">, quota: QuotaState, now: number) {
  if (quota !== "unknown") delete state.quotaUnknownSince;
  else state.quotaUnknownSince ??= new Date(now).toISOString();
}

/** One line for a fault in `doctor` and `status`: `<title> — <action>`. */
export const faultLine = (f: PipelineFault) => `${f.title} — ${f.action}`;

/**
 * pipelineFaults from what the pump leaves on disk: status.json (as read) and state.json. Both callers use this.
 * `excluded` (the config's exclude list) keeps repos out of scope now out of the repo-lookup, upkeep and launch-failing faults,
 * even before the cached repo list catches up. `windowStart` is the window's exact start, when `windowHours` is rounded.
 */
export function faultsFrom(status: Record<string, any>, state: Pick<State, "quotaUnknownSince" | "stuckWorktrees" | "selfUpdate" | "tickFailure" | "decisionFailures" | "codexReview" | "liveCheckout" | "repoCache" | "claudeLogin" | "upkeepFailures" | "digest" | "t3Schedules">, jobs: Job[], now: number, windowHours = STALLS_WINDOW_HOURS, excluded?: (repo: string) => boolean, windowStart?: number): PipelineFault[] {
  const q = status?.quota;
  return pipelineFaults({
    now, jobs, windowHours, windowStart, excluded,
    statusAt: typeof status?.at === "string" ? status.at : null,
    claudeLogin: state.claudeLogin,
    quotaUnknownSince: state.quotaUnknownSince,
    stuckWorktrees: state.stuckWorktrees,
    selfUpdate: state.selfUpdate,
    tickFailure: state.tickFailure,
    decisionFailures: state.decisionFailures,
    codexReviewFailure: state.codexReview?.failure,
    liveCheckout: state.liveCheckout,
    upkeepFailures: state.upkeepFailures,
    digest: state.digest,
    t3Schedules: state.t3Schedules,
    repos: excluded ? state.repoCache?.repos.filter((r) => !excluded(r.slug)) : state.repoCache?.repos,
    ...(q?.state === "unknown" && typeof q.detail === "string" ? { quotaDetail: q.detail } : {}),
  });
}
