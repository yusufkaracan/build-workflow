// Exercises the per-job lock (updateJob in src/store.ts) through its writers: a worker's heartbeat (beat), its finish
// and the pump's reaper, on the scratch state folder in AGENT_HOME. Prints what it saw as JSON for
// tests/job-lock.test.ts. A separate process so the racing writers below are real processes, like `pr-wait` beating in
// the background while the worker runs `job finish`. With the arguments "beat <id> <ms>" it only beats that job in a
// tight loop until beat() says STOP (or, as a safety net, the time is up), and prints how it ended.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATHS, readConfig } from "../../src/config";
import { beat, finish, type FinishIO } from "../../src/jobs";
import { pruneJobRecords } from "../../src/prune";
import { reap, type ReapIO } from "../../src/pump";
import { recordWorkspace } from "../../src/workspace";
import { ensureDirs, jobLockPath, jobPath, listJobs, listJobsStrict, loadJob, saveJob, updateJob, type Job, type State } from "../../src/store";

if (!process.env.AGENT_HOME?.startsWith(tmpdir())) {
  console.error("job-update: run only with AGENT_HOME set to a scratch folder");
  process.exit(2);
}
ensureDirs();

if (process.argv[2] === "beat") {
  const [id, ms] = [process.argv[3], Number(process.argv[4])];
  const until = Date.now() + ms;
  let beats = 0;
  let stopped = "";
  while (Date.now() < until) {
    const r = beat(id);
    if (!r.ok) {
      stopped = r.text;
      break;
    }
    beats++;
  }
  console.log(JSON.stringify({ beats, stopped }));
  process.exit(0);
}

const cfg = { ...readConfig(undefined, null, null), launchTimeoutMinutes: 15, staleMinutes: 60, planCooldownHours: 6, maxAttempts: 2 };
const job = (id: string, status: Job["status"], over: Partial<Job> = {}): Job => {
  const j: Job = {
    id, mode: "implement", repo: "o/a", issue: 1, defaultBranch: "main", status, attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true,
    createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), notes: [], ...over,
  };
  saveJob(j);
  return j;
};
// Lock directories and temp files left in the jobs folder: none should be, once every writer is done.
const leftovers = () => readdirSync(PATHS.jobs).filter((f) => !f.endsWith(".json"));
const calls: string[] = [];
const finishIO: FinishIO = {
  editLabels: (repo, n, add, remove = []) => void calls.push(`labels ${repo}#${n} +${add.join(",")} -${remove.join(",")}`),
  comment: (repo, n) => void calls.push(`comment ${repo}#${n}`),
  removeWorkspace: (j) => void calls.push(`removeWorkspace ${j.id}`),
  kick: () => void calls.push("kick"),
  settleDecisions: () => ({ handled: [], left: [] }),
  reconcileVision: (repo) => void calls.push(`reconcileVision ${repo}`),
  issueView: () => null,
  viewIssue: () => ({ state: "OPEN", labels: ["agent:improvement", "agent:stacked"], comments: [] }),
  prsForHead: () => [],
};
const reapIO: ReapIO = {
  editLabels: (repo, n, add, remove = []) => void calls.push(`labels ${repo}#${n} +${add.join(",")} -${remove.join(",")}`),
  comment: (repo, n) => void calls.push(`comment ${repo}#${n}`),
  removeWorkspace: (j) => void calls.push(`removeWorkspace ${j.id}`),
};
// The loop runs until it's told to STOP; the parent gives up on it after 20 s (ended below).
const startBeating = (id: string) =>
  Bun.spawn(["bun", import.meta.path, "beat", id, "60000"], { env: process.env, stdout: "pipe", stderr: "pipe" });
/** Wait until the beat loop has beaten at least once, so the terminal write below lands in the middle of it. */
async function beating(id: string) {
  const t0 = Date.now();
  while (!loadJob(id)?.heartbeatAt) {
    if (Date.now() - t0 > 10_000) throw new Error(`${id}: the beat loop never beat`);
    await Bun.sleep(1);
  }
  await Bun.sleep(20);
}
async function ended(p: ReturnType<typeof startBeating>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([p.exited.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), 20_000)))]);
  clearTimeout(timer); // or the pending timer keeps this process alive for the full 20 s
  if (timedOut) {
    p.kill();
    throw new Error("the beat loop was never told to STOP within 20 s");
  }
  const err = await new Response(p.stderr).text();
  if (p.exitCode !== 0) throw new Error(`beat loop exited ${p.exitCode}: ${err}`);
  return JSON.parse(await new Response(p.stdout).text()) as { beats: number; stopped: string };
}

const out: Record<string, unknown> = {};
const RUNS = 10;

// 1. A beat loop in another process against a finish: the finish survives every run, and the loop is told to stop.
{
  const runs = [];
  for (let i = 0; i < RUNS; i++) {
    const id = `beat-vs-finish-${i}`;
    job(id, "running");
    const p = startBeating(id);
    await beating(id);
    const text = finish(id, "done", "stacked", cfg, [], [], finishIO);
    const loop = await ended(p);
    runs.push({ status: loadJob(id)!.status, finished: text.startsWith(`job ${id} finished as done`), stopped: loop.stopped.startsWith(`STOP: job ${id} is done`), beats: loop.beats });
  }
  out.beatVsFinish = { survived: runs.filter((r) => r.status === "done").length, finished: runs.filter((r) => r.finished).length, stopped: runs.filter((r) => r.stopped).length, beat: runs.every((r) => r.beats > 0), runs: RUNS, statuses: runs.map((r) => r.status) };
}
// 2. A beat loop against the reaper. The reaper runs with a clock 3 h ahead, so even the loop's fresh heartbeats are
// past staleMinutes and it stalls the job: the stall survives every run, and the loop is told to stop.
{
  const runs = [];
  for (let i = 0; i < RUNS; i++) {
    const id = `beat-vs-reap-${i}`;
    job(id, "running", { issue: 100 + i });
    const p = startBeating(id);
    await beating(id);
    const state: State = { repos: {}, plansByDay: {} };
    reap(cfg, state, Date.now() + 3 * 3_600_000, { ...reapIO, listJobs: () => listJobs().filter((j) => j.id === id) });
    const loop = await ended(p);
    runs.push({ status: loadJob(id)!.status, stopped: loop.stopped.startsWith(`STOP: job ${id} is stalled`) });
  }
  out.beatVsReap = { survived: runs.filter((r) => r.status === "stalled").length, stopped: runs.filter((r) => r.stopped).length, runs: RUNS, statuses: runs.map((r) => r.status) };
}

// The cases below hold the job's lock (a directory, as another process would) while that "other writer" changes the
// record, then release it after 300 ms. The caller has to wait for the lock and decide on what the other writer wrote.
function otherWriter(id: string, change: Partial<Job>) {
  mkdirSync(jobLockPath(id));
  const changed = JSON.stringify({ ...loadJob(id), ...change }, null, 2) + "\n";
  const next = join(process.env.AGENT_HOME!, `${id}.next`);
  writeFileSync(next, changed);
  const proc = Bun.spawn(["bash", "-c", `sleep 0.3; mv '${next}' '${jobPath(id)}'; rm -rf '${jobLockPath(id)}'`]);
  return Object.assign(proc, { changed });
}

// 3. finish() on a job another writer finished meanwhile: "already finished", and no GitHub call or workspace removal.
{
  job("finished-meanwhile", "running", { issue: 7 });
  const holder = otherWriter("finished-meanwhile", { status: "blocked", summary: "needs the owner", finishedAt: new Date().toISOString() });
  calls.length = 0;
  const text = finish("finished-meanwhile", "done", "late", cfg, [], [], finishIO);
  await holder.exited;
  out.finishMeanwhile = { text, calls: [...calls], job: loadJob("finished-meanwhile") };
}
// 4. beat() on a job finished or stalled meanwhile: STOP, and the record stays as the other writer left it.
for (const status of ["done", "stalled"] as const) {
  const id = `beat-after-${status}`;
  job(id, "running");
  const holder = otherWriter(id, { status, finishedAt: new Date().toISOString() });
  const r = beat(id, "still going");
  await holder.exited;
  const again = beat(id, "still going");
  out[`beat-${status}`] = { first: r, again, unchanged: readFileSync(jobPath(id), "utf8") === holder.changed, notes: loadJob(id)!.notes, heartbeatAt: loadJob(id)!.heartbeatAt ?? null };
}
// 4b. The workspace a job gets is recorded only while it's still active; otherwise the new worktree is removed and the
// worker is told to stop.
{
  const ws = { path: "/nowhere/ws", branch: "agent/imp-1", base: "origin/agent/improvements" };
  const tryRecord = (id: string) => {
    let removed = false;
    try {
      recordWorkspace(id, ws, () => void (removed = true));
      return { ok: true, removed, workspace: loadJob(id)?.workspace ?? null };
    } catch (e) {
      return { ok: false, removed, error: (e as Error).message, workspace: loadJob(id)?.workspace ?? null };
    }
  };
  job("ws-running", "running");
  job("ws-stalled", "stalled");
  out.workspace = { running: tryRecord("ws-running"), stalled: tryRecord("ws-stalled"), missing: tryRecord("ws-missing") };
}
// 5. A per-job lock left by a crashed writer is taken over at once.
{
  job("stale-lock", "running");
  mkdirSync(jobLockPath("stale-lock"));
  const old = new Date(Date.now() - 60_000);
  utimesSync(jobLockPath("stale-lock"), old, old);
  const t0 = Date.now();
  const r = beat("stale-lock");
  out.staleLock = { ok: r.ok, ms: Date.now() - t0, beat: !!loadJob("stale-lock")!.heartbeatAt, lockGone: !existsSync(jobLockPath("stale-lock")) };
}
// 6. updateJob on a missing record: null, and nothing written (no record, no lock).
{
  let ran = false;
  const r = updateJob("missing-job", () => void (ran = true));
  out.missing = { result: r, ran, exists: existsSync(jobPath("missing-job")), lock: existsSync(jobLockPath("missing-job")) };
}
out.leftovers = leftovers();
// 7. Locks (and their recovery locks) never show up as records, and a pruned record's leftover locks (a crashed
// writer's, so past the stale limit) go with it; a young record's locks are left alone.
{
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const crashed = new Date(Date.now() - 60_000);
  job("prune-old", "done", { createdAt: old, finishedAt: old });
  job("prune-kept", "done");
  for (const id of ["prune-old", "prune-kept"]) for (const p of [jobLockPath(id), `${jobLockPath(id)}.recover`]) {
    mkdirSync(p);
    if (id === "prune-old") utimesSync(p, crashed, crashed);
  }
  const listed = listJobs().map((j) => j.id);
  const strict = listJobsStrict().map((j) => j.id);
  const records = readdirSync(PATHS.jobs).filter((f) => f.endsWith(".json")).length;
  const removed = pruneJobRecords(Date.now());
  out.locks = {
    listed: listed.filter((id) => id.startsWith("prune-")).sort(),
    strict: strict.filter((id) => id.startsWith("prune-")).sort(),
    allRecords: listed.length === records && strict.length === records,
    removed,
    left: readdirSync(PATHS.jobs).filter((f) => f.startsWith("prune-")).sort(),
  };
}
// 8. A record another writer changes while prune waits for its lock is decided on as changed: one that's no longer
// prunable stays, one that still is goes.
{
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  job("prune-raced", "done", { createdAt: old, finishedAt: old });
  job("prune-raced-still", "done", { createdAt: old, finishedAt: old });
  const a = otherWriter("prune-raced", { finishedAt: new Date().toISOString() });
  const b = otherWriter("prune-raced-still", { summary: "touched" });
  const removed = pruneJobRecords(Date.now()).sort();
  await Promise.all([a.exited, b.exited]);
  out.pruneRaced = { removed, left: readdirSync(PATHS.jobs).filter((f) => f.startsWith("prune-raced")).sort() };
}
console.log(JSON.stringify(out));
