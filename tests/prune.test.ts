import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";
import { JOB_RETENTION_DAYS, LOG_MAX_BYTES, pickPrunableJobs, pruneJobRecords, rotatePumpLog } from "../src/prune";
import { failedAttempts, type Job } from "../src/store";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
/** A job finished `days` ago (created an hour before that). */
const job = (id: string, status: Job["status"], days: number, over: Partial<Job> = {}): Job => ({
  id, mode: "implement", repo: "o/a", issue: 1, defaultBranch: "main", status, attempt: 1, quotaState: "normal", teamAllowed: false,
  codexReview: true, createdAt: new Date(NOW - days * DAY - 3_600_000).toISOString(), finishedAt: ago(days), notes: [], ...over,
});
const ids = (jobs: Job[]) => jobs.map((j) => j.id).sort();

describe("pickPrunableJobs", () => {
  test("a done or blocked job past 30 days goes; one 29 days old stays", () => {
    const jobs = [job("done-31", "done", 31), job("blocked-31", "blocked", 31), job("done-29", "done", 29), job("blocked-29", "blocked", 29)];
    expect(ids(pickPrunableJobs(jobs, NOW))).toEqual(["blocked-31", "done-31"]);
    expect(JOB_RETENTION_DAYS).toBe(30);
  });

  test("active jobs are never picked, however old", () => {
    const jobs = [job("launched", "launched", 400, { finishedAt: undefined }), job("running", "running", 400, { finishedAt: undefined }),
      job("running-with-finish", "running", 400)];
    expect(pickPrunableJobs(jobs, NOW)).toEqual([]);
  });

  test("a counted failed attempt is kept, so failedAttempts gives the same count after pruning", () => {
    const jobs = [
      job("failed", "failed", 90), job("stalled", "stalled", 90), job("stalled-2", "stalled", 90, { issue: 2 }),
      job("done", "done", 90), job("refused", "failed", 90, { launchFailed: true }),
      job("plan-failed", "failed", 90, { mode: "plan", issue: undefined }), job("plan-stalled", "stalled", 90, { mode: "plan", issue: undefined }),
    ];
    const pruned = new Set(pickPrunableJobs(jobs, NOW));
    expect(ids([...pruned])).toEqual(["done", "plan-failed", "plan-stalled", "refused"]);
    const kept = jobs.filter((j) => !pruned.has(j));
    for (const issue of [1, 2]) expect(failedAttempts(kept, "o/a", issue)).toBe(failedAttempts(jobs, "o/a", issue));
    expect(failedAttempts(kept, "o/a", 1)).toBe(2);
  });

  test("falls back to createdAt without finishedAt, and keeps a job whose date doesn't parse", () => {
    const jobs = [
      job("no-finish-old", "done", 0, { finishedAt: undefined, createdAt: ago(31) }),
      job("no-finish-new", "done", 0, { finishedAt: undefined, createdAt: ago(29) }),
      job("bad-date", "done", 0, { finishedAt: "not a date" }),
    ];
    expect(ids(pickPrunableJobs(jobs, NOW))).toEqual(["no-finish-old"]);
  });
});

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const scratch = () => {
  const r = mkdtempSync(join(tmpdir(), "prune-"));
  roots.push(r);
  return r;
};

describe("pruneJobRecords", () => {
  test("deletes old records only; leaves files that don't parse, non-JSON files and jobs whose worktree is still there", () => {
    const root = scratch();
    const dir = join(root, "jobs");
    const worktrees = join(root, "worktrees");
    mkdirSync(dir);
    mkdirSync(worktrees);
    const put = (j: Job) => writeFileSync(join(dir, `${j.id}.json`), JSON.stringify(j));
    put(job("old-done", "done", 31));
    put(job("new-done", "done", 29));
    put(job("old-stalled", "stalled", 31));
    put(job("old-refused", "failed", 31, { launchFailed: true }));
    put(job("old-stuck-tree", "done", 31));
    put(job("old-stuck-sync", "done", 31));
    mkdirSync(join(worktrees, "old-stuck-tree"));
    mkdirSync(join(worktrees, "old-stuck-sync-sync"));
    writeFileSync(join(dir, "garbled.json"), "{ not json");
    writeFileSync(join(dir, "array.json"), "[1, 2]");
    writeFileSync(join(dir, "no-status.json"), JSON.stringify({ id: "no-status", createdAt: ago(400) }));
    writeFileSync(join(dir, "old-done.json.tmp-123"), "{}");
    expect(pruneJobRecords(NOW, dir, worktrees).sort()).toEqual(["old-done.json", "old-refused.json"]);
    expect(readdirSync(dir).sort()).toEqual([
      "array.json", "garbled.json", "new-done.json", "no-status.json", "old-done.json.tmp-123", "old-stalled.json", "old-stuck-sync.json", "old-stuck-tree.json",
    ]);
  });

  test("a missing jobs folder is nothing to prune", () => {
    expect(pruneJobRecords(NOW, join(tmpdir(), "prune-does-not-exist"))).toEqual([]);
  });
});

describe("rotatePumpLog", () => {
  test("over the limit, pump.log becomes pump.log.1, replacing the older one", () => {
    const dir = scratch();
    writeFileSync(join(dir, "pump.log"), "x".repeat(LOG_MAX_BYTES + 1));
    writeFileSync(join(dir, "pump.log.1"), "older");
    expect(rotatePumpLog(dir)).toBe(LOG_MAX_BYTES + 1);
    expect(existsSync(join(dir, "pump.log"))).toBe(false);
    expect(statSync(join(dir, "pump.log.1")).size).toBe(LOG_MAX_BYTES + 1);
  });

  test("at or under the limit, or missing, nothing changes", () => {
    const dir = scratch();
    expect(rotatePumpLog(dir)).toBeNull();
    writeFileSync(join(dir, "pump.log"), "x".repeat(LOG_MAX_BYTES));
    writeFileSync(join(dir, "pump.log.1"), "older");
    expect(rotatePumpLog(dir)).toBeNull();
    expect(statSync(join(dir, "pump.log")).size).toBe(LOG_MAX_BYTES);
    expect(readFileSync(join(dir, "pump.log.1"), "utf8")).toBe("older");
  });

  test("the limit is 1 MiB", () => {
    expect(LOG_MAX_BYTES).toBe(1024 * 1024);
  });
});

// tick() writes jobs and pump.log under PATHS, so it runs in its own process on a scratch state folder.
describe("the pump tick", () => {
  let out: Record<string, any>;
  beforeAll(() => {
    const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "prune-tick.ts")], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "prune-test-")) }, stdout: "pipe", stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    out = JSON.parse(p.stdout.toString());
  });

  test("prunes old records and rotates pump.log, even while paused; log() then starts a fresh pump.log", () => {
    expect(out.paused.files).toEqual([
      "20261001-0000-implement-a-1-new1.json", "20261001-0000-implement-a-1-old2.json", "20261001-0000-implement-a-1-runn.json",
    ]);
    expect(out.paused.attemptsAfter).toBe(out.paused.attemptsBefore);
    expect(out.paused.logs).toEqual(["pump.log", "pump.log.1"]);
    expect(out.paused.rotatedSize).toBe(2 * LOG_MAX_BYTES);
    expect(out.paused.freshLog).toContain("log: rotated pump.log (2097152 bytes) to pump.log.1");
    expect(out.paused.freshLog).toContain("prune: removed 1 job records older than 30d");
    expect(out.paused.freshLog.length).toBeLessThan(1000);
    expect(out.paused.passCalls).toBe(1);
  });

  test("runs the T3 worktree prune once, after the pass, even while paused, with the tick's 12-minute deadline", () => {
    expect(out.paused.t3).toMatchObject({ calls: 1, order: ["keep-alive after 1 pass(es)", "prune after 1 pass(es)"] });
    expect(out.paused.t3.deadlineInMs[0]).toBeGreaterThan(11 * 60_000);
    expect(out.paused.t3.deadlineInMs[0]).toBeLessThanOrEqual(12 * 60_000);
  });

  test("a dry run prunes and rotates nothing", () => {
    expect(out.dryRun.files).toContain("20261001-0000-implement-a-1-old3.json");
    expect(out.dryRun.logSize).toBe(LOG_MAX_BYTES + 1);
  });

  test("a dry run never runs the T3 worktree prune", () => {
    expect(out.dryRun.t3Calls).toBe(0);
  });

  test("calls the Claude keep-alive once, after the pass and before the prune, with the tick's 12-minute deadline; never on a dry run (#112)", () => {
    // Whether it does anything while paused is its own call (tests/keepalive.test.ts): it stands down.
    expect(out.paused.keep.calls).toBe(1);
    expect(out.paused.keep.deadlineInMs[0]).toBeGreaterThan(11 * 60_000);
    expect(out.paused.keep.deadlineInMs[0]).toBeLessThanOrEqual(12 * 60_000);
    expect(out.dryRun.keepCalls).toBe(0);
  });

  test("a keep-alive that throws is logged, and the prune and the tick go on (#112)", () => {
    expect(out.failing.log.some((l: string) => l.endsWith("claude keep-alive failed: keep-alive exploded"))).toBe(true);
    expect(out.failing.log.some((l: string) => l.endsWith("t3-prune failed: t3 scan exploded"))).toBe(true);
    expect(out.failing.threw).toBeNull();
    expect(out.failing.tickFailure).toBeNull();
  });

  test("failures in either step are logged and don't stop the tick", () => {
    expect(out.failing.threw).toBeNull();
    expect(out.failing.passCalls).toBe(1);
    expect(out.failing.files).toContain("20261001-0000-implement-a-1-old3.json");
    expect(out.failing.log.some((l: string) => l.includes("log rotation failed:"))).toBe(true);
    expect(out.failing.log.some((l: string) => l.includes("prune failed:"))).toBe(true);
  });

  test("a T3 prune that throws is logged, and the tick goes on without a tick-failing record", () => {
    expect(out.failing.log.some((l: string) => l.endsWith("t3-prune failed: t3 scan exploded"))).toBe(true);
    expect(out.failing.tickFailure).toBeNull();
  });
});
