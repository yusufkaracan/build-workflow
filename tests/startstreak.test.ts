import { describe, expect, test } from "bun:test";
import { probeHold, startStreak } from "../src/startstreak";
import type { Job } from "../src/store";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const MIN = 60_000;
const ago = (m: number) => new Date(NOW - m * MIN).toISOString();
const job = (status: Job["status"], launched: number, over: Partial<Job> = {}): Job => ({
  id: `j-${status}-${launched}`, mode: "implement", repo: "o/a", issue: 1, defaultBranch: "main", status, attempt: 1, quotaState: "normal",
  teamAllowed: false, codexReview: true, createdAt: ago(launched), notes: [], ...over,
});
/** Launched `m` minutes ago, stalled 15 minutes later because no worker claimed it. */
const never = (m: number, over: Partial<Job> = {}) => job("stalled", m, { finishedAt: ago(m - 15), ...over });
const claimed = (m: number, status: Job["status"] = "done") => job(status, m, { startedAt: ago(m - 1), ...(status === "running" ? {} : { finishedAt: ago(m - 5) }) });
const hold = (jobs: Job[], now = NOW) => {
  const s = startStreak(jobs, now);
  return s && probeHold(s, now);
};

describe("startStreak (#139)", () => {
  test("none without a never-started launch; refused launches and claimed jobs that stalled don't make one", () => {
    expect(startStreak([], NOW)).toBeNull();
    expect(startStreak([claimed(90), claimed(60, "stalled"), job("failed", 30, { launchFailed: true, finishedAt: ago(30) }), job("launched", 5)], NOW)).toBeNull();
  });
  test("counts those launched since the newest claimed job, whatever their order on disk and the claimed job's end", () => {
    for (const status of ["running", "done", "failed", "blocked", "stalled"] as const)
      expect(startStreak([never(40), never(200), claimed(100, status), never(70)], NOW)).toMatchObject({ count: 2, since: ago(70) });
    expect(startStreak([never(200), never(100), claimed(50, "running")], NOW)).toBeNull();
  });
  test("a late claim of a job launched before them doesn't end it; one of a later launch does", () => {
    const early = job("running", 101, { startedAt: ago(1) });
    expect(startStreak([early, never(100), never(99)], NOW)).toMatchObject({ count: 2 });
    expect(startStreak([early, never(100), never(99), claimed(10, "running")], NOW)).toBeNull();
  });
  test("a refused launch in between neither ends nor lengthens it", () => {
    expect(startStreak([never(90), job("failed", 60, { launchFailed: true, finishedAt: ago(60) }), never(40)], NOW)).toMatchObject({ count: 2 });
  });
  test("the next probe waits 0, 30, 60, then 120 min at most, from the last one's end", () => {
    const run = (n: number) => Array.from({ length: n }, (_, i) => never(500 - i * 20));
    for (const [n, wait] of [[1, 0], [2, 30], [3, 60], [4, 120], [5, 120], [9, 120]] as const) {
      const jobs = run(n);
      const ended = Date.parse(jobs.at(-1)!.finishedAt!);
      expect(hold(jobs, ended + wait * MIN)).toBeNull();
      if (wait) expect(hold(jobs, ended + wait * MIN - 1)).toContain(`the last ${n} launches never started a worker in T3; next probe at `);
    }
  });
  test("while a launch is unclaimed nothing else goes out, also after the first one and past the wait", () => {
    for (const jobs of [[never(20)], [never(300), never(200)]])
      expect(hold([...jobs, job("launched", 2)])).toEndWith("waiting to see whether the one now launched does");
  });
  test("an unreadable or future end (the clock was set back) doesn't hold the probe forever", () => {
    for (const finishedAt of [undefined, "soon", ago(-600)]) expect(hold([never(60), never(40, { finishedAt })])).toBeNull();
  });
});
