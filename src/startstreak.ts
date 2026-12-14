import { neverStarted, type Job } from "./store";

/**
 * Launches in a row that T3 accepted (or didn't answer) but whose worker never started (store.ts neverStarted): usually
 * the provider is broken in T3, or the "Agent job" schedule's model is gone. The pump then launches one probe at a time
 * with growing waits, and src/faults.ts raises `workers-not-starting`. Worked out from the job records alone. The next
 * launch that is claimed ends it; a claim of one launched before them doesn't, since T3 failed to start those after it.
 */
export type StartStreak = {
  count: number;
  /** When the first of them was launched. */
  since: string;
  /** Whether a launch is still waiting for its worker to claim it: nothing else launches until that is settled. */
  waiting: boolean;
  /** The earliest time of the next probe, in ms since the epoch; 0 when nothing has to be waited for. */
  probeAt: number;
};

/** How long the next probe waits after the 2nd, 3rd and later never-started launch in a row; after the 1st it doesn't. */
export const PROBE_WAIT_MINUTES = [30, 60, 120];

/**
 * The current streak: the never-started jobs launched since the newest job a worker claimed, or null when there are
 * none. Launches that failed before a thread could start (launchFailed) say nothing about T3's workers and are ignored.
 */
export function startStreak(jobs: Job[], now: number): StartStreak | null {
  const launchedAt = (j: Job) => Date.parse(j.createdAt);
  let claimed = -Infinity;
  for (const j of jobs) if (j.startedAt && launchedAt(j) > claimed) claimed = launchedAt(j);
  const dead = jobs.filter((j) => neverStarted(j) && launchedAt(j) > claimed).sort((a, b) => launchedAt(a) - launchedAt(b));
  if (!dead.length) return null;
  const ended = Date.parse(dead.at(-1)!.finishedAt ?? "");
  const wait = dead.length < 2 ? 0 : PROBE_WAIT_MINUTES[Math.min(dead.length - 2, PROBE_WAIT_MINUTES.length - 1)]!;
  return {
    count: dead.length,
    since: dead[0]!.createdAt,
    waiting: jobs.some((j) => j.status === "launched"),
    // An unreadable end, or one in the future (the clock was set back), can't be waited from: the probe may go out now.
    probeAt: wait && ended <= now ? ended + wait * 60_000 : 0,
  };
}

const times = (n: number) => (n === 1 ? "the last launch" : `the last ${n} launches`);

/** Why nothing may launch at `now` during `streak`, or null when a probe may go out. */
export function probeHold(streak: StartStreak, now: number): string | null {
  const why = `holding launches: ${times(streak.count)} never started a worker in T3`;
  if (streak.waiting) return `${why}; waiting to see whether the one now launched does`;
  if (streak.probeAt > now) return `${why}; next probe at ${new Date(streak.probeAt).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return null;
}

/** For the decision of a pass that launches its probe. */
export const probeNote = (streak: StartStreak) => ` (one at a time, as a probe: ${times(streak.count)} never started a worker in T3)`;
