// Runs pump ticks (with a stand-in pass) on the scratch state folder in AGENT_HOME, seeded with old and new job records
// and an oversized pump.log, and prints what was left as JSON for tests/prune.test.ts. A separate process because PATHS
// is fixed when src/config is first imported, and bun test shares modules between test files.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATHS } from "../../src/config";
import { LOG_MAX_BYTES } from "../../src/prune";
import { tick } from "../../src/pump";
import { ensureDirs, failedAttempts, listJobs, loadState, saveJob, type Job } from "../../src/store";

if (!process.env.AGENT_HOME?.startsWith(tmpdir())) {
  console.error("prune-tick: run only with AGENT_HOME set to a scratch folder");
  process.exit(2);
}

ensureDirs();
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const job = (id: string, status: Job["status"], days: number, over: Partial<Job> = {}): Job => {
  const j: Job = {
    id, mode: "implement", repo: "o/a", issue: 1, defaultBranch: "main", status, attempt: 1, quotaState: "normal", teamAllowed: false,
    codexReview: true, createdAt: ago(days + 1), finishedAt: ago(days), notes: [], ...over,
  };
  saveJob(j);
  return j;
};
job("20261001-0000-implement-a-1-old1", "done", 31);
job("20261001-0000-implement-a-1-old2", "stalled", 40); // a counted attempt: kept
job("20261001-0000-implement-a-1-new1", "done", 2);
job("20261001-0000-implement-a-1-runn", "running", 60, { finishedAt: undefined });
const pass = { calls: 0 };
// The T3 worktree prune is a stand-in too: it would otherwise scan this machine's real ~/.t3.
const t3 = { calls: 0, order: [] as string[], deadlineInMs: [] as number[] };
// So is the Claude keep-alive: it would otherwise read this machine's real ~/.claude and could start `claude`. It logs
// into the prune's order list, so the test sees which ran first.
const keep = { calls: 0, deadlineInMs: [] as number[] };
const t3Prune = (tickDeadline: number) => {
  t3.calls++;
  t3.order.push(`prune after ${pass.calls} pass(es)`);
  t3.deadlineInMs.push(tickDeadline - Date.now());
};
const keepAlive = (tickDeadline: number) => {
  keep.calls++;
  t3.order.push(`keep-alive after ${pass.calls} pass(es)`);
  keep.deadlineInMs.push(tickDeadline - Date.now());
};
const files = () => readdirSync(PATHS.jobs).sort();
const logs = () => readdirSync(PATHS.logs).sort();
const pumpLog = () => (existsSync(join(PATHS.logs, "pump.log")) ? readFileSync(join(PATHS.logs, "pump.log"), "utf8") : "");

// A full pump.log, and a paused pipeline.
writeFileSync(join(PATHS.logs, "pump.log"), "x".repeat(2 * LOG_MAX_BYTES));
writeFileSync(join(PATHS.logs, "pump.log.1"), "older rotation");
writeFileSync(PATHS.paused, "now");
const attemptsBefore = failedAttempts(listJobs(), "o/a", 1);
await tick({}, async () => {
  pass.calls++;
  return false;
}, t3Prune, keepAlive);
const paused = {
  files: files(),
  logs: logs(),
  rotatedSize: statSync(join(PATHS.logs, "pump.log.1")).size,
  freshLog: pumpLog(),
  attemptsBefore,
  attemptsAfter: failedAttempts(listJobs(), "o/a", 1),
  passCalls: pass.calls,
  t3: structuredClone(t3),
  keep: structuredClone(keep),
};

// A dry run changes nothing.
job("20261001-0000-implement-a-1-old3", "blocked", 50);
writeFileSync(join(PATHS.logs, "pump.log"), "y".repeat(LOG_MAX_BYTES + 1));
t3.calls = 0;
keep.calls = 0;
await tick({ dryRun: true }, async () => false, t3Prune, keepAlive);
const dryRun = { files: files(), logSize: statSync(join(PATHS.logs, "pump.log")).size, t3Calls: t3.calls, keepCalls: keep.calls };

// Both steps fail: the jobs folder is read-only and pump.log.1 is a directory. Both are logged; the tick still runs its pass.
rmSync(join(PATHS.logs, "pump.log.1"));
mkdirSync(join(PATHS.logs, "pump.log.1"));
writeFileSync(join(PATHS.logs, "pump.log.1", "keep"), "x");
chmodSync(PATHS.jobs, 0o500);
pass.calls = 0;
let threw: string | null = null;
try {
  await tick({}, async () => {
    pass.calls++;
    return false;
  }, () => {
    throw new Error("t3 scan exploded");
  }, () => {
    throw new Error("keep-alive exploded");
  });
} catch (e) {
  threw = (e as Error).message;
}
chmodSync(PATHS.jobs, 0o700);
const failing = { files: files(), passCalls: pass.calls, threw, log: pumpLog().split("\n").filter((l) => /prune|rotat|keep-alive/.test(l)), tickFailure: loadState().tickFailure ?? null };

console.log(JSON.stringify({ paused, dryRun, failing }));
