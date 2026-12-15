// Runs the pump's reaper against fake GitHub labels, comments and worktree removal, on the scratch state folder in
// AGENT_HOME, and prints what it saw as JSON for tests/reap.test.ts. It is a separate process because PATHS is fixed
// when src/config is first imported, and bun test shares modules between test files.
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATHS, readConfig } from "../../src/config";
import { brief } from "../../src/jobs";
import { reap, type ReapIO } from "../../src/pump";
import { ensureDirs, failedAttempts, listJobs, saveJob, type Job, type State } from "../../src/store";

if (!process.env.AGENT_HOME?.startsWith(tmpdir())) {
  console.error("pump-reap: run only with AGENT_HOME set to a scratch folder");
  process.exit(2);
}

ensureDirs();
const cfg = { ...readConfig(undefined, null, null), launchTimeoutMinutes: 15, staleMinutes: 60, planCooldownHours: 6, maxAttempts: 2 };
const NOW = Date.parse("2026-12-01T12:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

// createdAt orders listJobs(), so the jobs whose GitHub calls fail come first and the rest must still be reaped.
let order = 0;
const job = (id: string, status: Job["status"], over: Partial<Job> = {}): Job => {
  const j: Job = {
    id, mode: "implement", repo: "o/a", defaultBranch: "main", status, attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true,
    createdAt: new Date(NOW - 24 * 3_600_000 + order++ * 1000).toISOString(), notes: [], ...over,
  };
  saveJob(j);
  return j;
};
const running = (id: string, beatMin: number, over: Partial<Job> = {}) => job(id, "running", { startedAt: ago(beatMin), heartbeatAt: ago(beatMin), ...over });

// Their worktrees can't be deleted (root-owned files): an implement job and a plan job, reaped first.
running("rm-fails", 61, { issue: 8 });
running("rm-fails-plan", 61, { mode: "plan", repo: "o/e" });
// GitHub fails for these: the editLabels call for #5, the comment for #6.
running("label-fails", 61, { issue: 5 });
running("comment-fails", 61, { issue: 6 });
// launched: one past launchTimeoutMinutes, one inside it.
job("launched-old", "launched", { issue: 1, createdAt: ago(16) });
job("launched-young", "launched", { issue: 2, createdAt: ago(14) });
// running: stale with an earlier stalled attempt (reaching maxAttempts), and fresh.
job("prior-stall-3", "stalled", { issue: 3, startedAt: ago(600), summary: "earlier stall" });
running("running-stale-3", 61, { issue: 3 });
running("running-fresh", 59, { issue: 7 });
// running on issue 4: its only earlier failure was a refused launch, which doesn't count.
job("prior-refused-4", "failed", { issue: 4, launchFailed: true, summary: "launch failed: webhook HTTP 404" });
running("running-stale-4", 61, { issue: 4 });
// Launches T3 accepted whose worker never started (#139). On #30, which already has 2 counted attempts (the owner removed
// agent:needs-human to allow another try); twice on #31, the issue's reproduction; on #32, whose label edit fails.
for (const n of [1, 2]) job(`prior-fail-30-${n}`, "failed", { issue: 30, startedAt: ago(700), finishedAt: ago(600) });
job("never-30", "launched", { issue: 30, createdAt: ago(16) });
job("never-31-a", "launched", { issue: 31, createdAt: ago(40) });
job("never-31-b", "launched", { issue: 31, createdAt: ago(16) });
job("never-32", "launched", { issue: 32, createdAt: ago(16) });
// Plans: launched today, yesterday just before midnight, and on a day whose count is already 0.
job("never-plan", "launched", { mode: "plan", repo: "o/g", createdAt: ago(16) });
job("never-plan-yesterday", "launched", { mode: "plan", repo: "o/h", createdAt: "2026-11-30T23:55:00.000Z" });
job("never-plan-zero", "launched", { mode: "plan", repo: "o/i", createdAt: "2026-11-29T12:00:00.000Z" });
// Plan jobs on their council: one lease still ahead, one lease that ran out more than staleMinutes ago.
running("council-leased", 120, { mode: "plan", repo: "o/b", councilUntil: new Date(NOW + 10 * 60_000).toISOString() });
running("council-expired", 120, { mode: "plan", repo: "o/c", councilUntil: ago(61) });
// Finished jobs, all long past every threshold: never touched.
const finished = (["done", "failed", "blocked", "stalled"] as const).map((s) =>
  job(`finished-${s}`, s, { issue: 9, mode: s === "stalled" ? "plan" : "implement", repo: "o/d", heartbeatAt: ago(500), summary: `was ${s}` }));

// Writers that raced the reaper: its listing (the snapshot below) still shows them stale and running, but by the time it
// updates each one, a beat has landed (fresh heartbeat), or the worker finished it, or its worker claimed a launch.
const racedSnapshot = [
  running("raced-beat", 61, { issue: 20 }),
  running("raced-finish", 61, { issue: 21 }),
  running("raced-finish-plan", 61, { mode: "plan", repo: "o/f" }),
  job("raced-claim", "launched", { issue: 22, createdAt: ago(16) }),
];
const raced = {
  "raced-beat": { heartbeatAt: ago(1) },
  "raced-finish": { status: "done", finishedAt: ago(1), summary: "stacked" },
  "raced-finish-plan": { status: "done", finishedAt: ago(1), summary: "filed one" },
  "raced-claim": { status: "running", startedAt: ago(1), heartbeatAt: ago(1) },
} as const;
for (const j of racedSnapshot) saveJob({ ...j, ...raced[j.id as keyof typeof raced] } as Job);

const labels: string[] = [];
const comments: string[] = [];
const removed: string[] = [];
const io: ReapIO = {
  editLabels: (repo, n, add, remove = []) => {
    if (n === 5 || n === 32) throw new Error("gh: label edit failed");
    labels.push(`${repo}#${n} +${add.join(",")} -${remove.join(",")}`);
  },
  comment: (repo, n, body) => {
    if (n === 6) throw new Error("gh: comment failed");
    comments.push(`${repo}#${n} ${body}`);
  },
  removeWorkspace: (j) => {
    removed.push(j.id);
    if (j.id.startsWith("rm-fails")) throw new Error(`EACCES: permission denied, rmdir '${PATHS.worktrees}/${j.id}/node_modules'`);
  },
};
const state: State = { repos: {}, plansByDay: { "2026-11-29": 0, "2026-11-30": 3, "2026-12-01": 2 } };
// The reaper starts from every record, as listJobs() would give them, except the raced ones, which it sees as they were.
const snapshot = () => [...listJobs().filter((j) => !(j.id in raced)), ...racedSnapshot].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
reap(cfg, state, NOW, { ...io, listJobs: snapshot });

const after = Object.fromEntries(listJobs().map((j) => [j.id, j]));
console.log(JSON.stringify({
  now: NOW,
  jobs: Object.fromEntries(Object.values(after).map((j) => [j.id, { status: j.status, summary: j.summary ?? null, finishedAt: j.finishedAt ?? null }])),
  finishedUntouched: finished.every((j) => JSON.stringify(after[j.id]) === JSON.stringify(j)),
  labels,
  comments,
  removed,
  repos: state.repos,
  plansByDay: state.plansByDay,
  attempts: Object.fromEntries([1, 3, 30, 31, 32].map((n) => [n, failedAttempts(listJobs(), "o/a", n)])),
  lateBrief: brief("launched-old", cfg, { t3Worktree: () => null }),
  log: existsSync(join(PATHS.logs, "pump.log")) ? readFileSync(join(PATHS.logs, "pump.log"), "utf8") : "",
}));
