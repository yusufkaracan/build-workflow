// Exercises the state.json lock (updateState / commitState in src/store.ts) and a job finishing in the middle of a
// pump tick, on the scratch state folder in AGENT_HOME, and prints what it saw as JSON for tests/store.test.ts. It is
// a separate process because PATHS is fixed when src/config is first imported, and bun test shares modules between
// test files. With the argument "increment <n>" it only adds 1 to a counter n times, for the concurrency test.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PATHS, readConfig } from "../../src/config";
import { finish, type FinishIO } from "../../src/jobs";
import { trackCodexReview } from "../../src/faults";
import { commitState, dayKey, ensureDirs, loadState, recordWebhookFailure, saveJob, saveState, updateState, type State } from "../../src/store";

if (!process.env.AGENT_HOME?.startsWith(tmpdir())) {
  console.error("state-update: run only with AGENT_HOME set to a scratch folder");
  process.exit(2);
}
ensureDirs();

if (process.argv[2] === "increment") {
  for (let i = 0; i < Number(process.argv[3]); i++) updateState((s) => void (s.plansByDay.counter = (s.plansByDay.counter ?? 0) + 1));
  process.exit(0);
}

const out: Record<string, unknown> = {};
const leftovers = () => readdirSync(PATHS.state.replace(/\/state\.json$/, "")).filter((f) => f.startsWith("state.") && f !== "state.json");

// 1. A plain update: applied, written, and no lock or temp file left behind.
{
  const r = updateState((s) => void (s.repos["o/x"] = { lastPlanIssue: 3 }));
  out.plain = { returned: r.repos["o/x"], onDisk: loadState().repos["o/x"], leftovers: leftovers() };
}
// 2. A lock left behind by a crashed process is taken over.
{
  mkdirSync(PATHS.stateLock);
  const old = new Date(Date.now() - 60_000);
  utimesSync(PATHS.stateLock, old, old);
  const t0 = Date.now();
  updateState((s) => void (s.quotaUnknownSince = "2026-12-01T00:00:00.000Z"));
  out.stale = { ms: Date.now() - t0, onDisk: loadState().quotaUnknownSince, leftovers: leftovers() };
}
// 3. A lock another process holds right now is waited for, not broken.
{
  mkdirSync(PATHS.stateLock);
  const holder = Bun.spawn(["bash", "-c", `sleep 0.3; rmdir '${PATHS.stateLock}'`]);
  const t0 = Date.now();
  updateState((s) => void (s.repos["o/x"].lastPlanIssue = 4));
  await holder.exited;
  out.held = { ms: Date.now() - t0, onDisk: loadState().repos["o/x"], leftovers: leftovers() };
}
// 4. Four processes adding 1 at the same time, 25 times each: no update is lost.
{
  updateState((s) => void (s.plansByDay.counter = 0));
  const procs = Array.from({ length: 4 }, () => Bun.spawn(["bun", import.meta.path, "increment", "25"], { env: process.env, stderr: "pipe" }));
  const codes = await Promise.all(procs.map((p) => p.exited));
  out.concurrent = { codes, counter: loadState().plansByDay.counter, leftovers: leftovers() };
  updateState((s) => void delete s.plansByDay.counter);
}
// 4b. The same, starting from a stale lock that all four see at once: only one of them may take it over at a time.
{
  updateState((s) => void (s.plansByDay.counter = 0));
  mkdirSync(PATHS.stateLock);
  const old = new Date(Date.now() - 60_000);
  utimesSync(PATHS.stateLock, old, old);
  const procs = Array.from({ length: 4 }, () => Bun.spawn(["bun", import.meta.path, "increment", "25"], { env: process.env, stderr: "pipe" }));
  const codes = await Promise.all(procs.map((p) => p.exited));
  out.concurrentStale = { codes, counter: loadState().plansByDay.counter, leftovers: leftovers() };
  updateState((s) => void delete s.plansByDay.counter);
}
// 4c. A writer that stalled past the stale limit while someone else took its lock over, wrote and still holds it:
// it neither writes its out-of-date copy nor removes the other's lock, but waits and applies its change again.
{
  let calls = 0;
  let t0 = 0;
  let waitedMs = 0;
  updateState((s) => {
    calls++;
    if (calls === 1) {
      rmSync(PATHS.stateLock, { recursive: true, force: true });
      mkdirSync(PATHS.stateLock);
      writeFileSync(join(PATHS.stateLock, "owner"), "someone-else");
      writeFileSync(PATHS.state, JSON.stringify({ ...loadState(), decisionSeen: { "o/r#1": "theirs" } }));
      Bun.spawn(["bash", "-c", `sleep 0.3; rm -rf '${PATHS.stateLock}'`]);
      t0 = Date.now();
    } else waitedMs = Date.now() - t0;
    s.repos["o/x"].lastPlannedAt = "ours";
  });
  const s = loadState();
  out.overran = { calls, waitedMs, theirs: s.decisionSeen, ours: s.repos["o/x"].lastPlannedAt, leftovers: leftovers() };
}
// 5. A job finishes between a tick's load and its save: both sides' changes survive, and the tick doesn't bring back
// a field another writer changed meanwhile.
{
  const URL = "https://hooks.example.test/secret-token";
  const seeded: State = {
    repos: { "o/p": {}, "o/c": { labelsVersion: 1 } }, plansByDay: {}, quotaUnknownSince: "2026-12-01T00:00:00.000Z",
    codexReview: { failure: { since: "2026-12-01T00:00:00.000Z", lastAt: "2026-12-01T00:00:00.000Z", count: 1, exit: 1, viaProxy: true, error: "first" } },
  };
  saveState(seeded);
  const cfg = { ...readConfig(undefined, null, null), planCooldownHours: 6 };
  saveJob({ id: "plan-mid-tick", mode: "plan", repo: "o/p", defaultBranch: "main", status: "running", attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true, createdAt: "2026-12-01T00:00:00.000Z", notes: [] });
  const io: FinishIO = { editLabels: () => {}, comment: () => {}, removeWorkspace: () => {}, kick: () => {}, settleDecisions: () => ({ handled: [], left: [] }), reconcileVision: () => {}, issueView: () => null, viewIssue: () => null, prsForHead: () => [] };

  // The tick loads the state and starts its pass.
  const state = loadState();
  const base = structuredClone(state);
  // Meanwhile: the worker finishes, and the quota feed recovers (another writer clears quotaUnknownSince).
  finish("plan-mid-tick", "blocked", "needs the owner", cfg, [7], [], io);
  updateState((s) => void delete s.quotaUnknownSince);
  // ...and another worker's Codex review fails again (a field the pump never touches).
  updateState((s) => trackCodexReview(s, { ok: false, exit: 124, viaProxy: true, error: "second" }, Date.parse("2026-12-01T02:00:00.000Z")));
  // The tick's own changes: a refused launch and a plan launch elsewhere.
  recordWebhookFailure(state, URL, 404, "hook_not_found");
  state.plansByDay[dayKey()] = 1;
  state.repos["o/c"].lastPlannedAt = "2026-12-01T01:00:00.000Z";
  commitState(base, state);
  out.midTick = { state: loadState(), leftovers: leftovers() };
}
// 6. A writer that refuses an unreadable state.json (review()'s outcome) throws and leaves the file as it was; a missing
// file is still created, and a plain writer still starts over from an empty state, as before.
{
  const damaged = '{"repos": {"o/r": {"lastPlanIssue": 5}}, "plansByDay": {'; // cut off mid-write by another tool, say
  writeFileSync(PATHS.state, damaged);
  let error = "";
  try {
    updateState((s) => void (s.codexReview = { lastOkAt: "2026-12-05T00:00:00.000Z" }), { refuseUnreadable: true });
  } catch (e) {
    error = (e as Error).message;
  }
  const kept = readFileSync(PATHS.state, "utf8") === damaged;
  const afterRefusal = leftovers();
  writeFileSync(PATHS.state, "[1, 2]");
  let arrayRefused = false;
  try {
    updateState(() => {}, { refuseUnreadable: true });
  } catch {
    arrayRefused = true;
  }
  rmSync(PATHS.state);
  updateState((s) => void (s.codexReview = { lastOkAt: "2026-12-05T00:00:00.000Z" }), { refuseUnreadable: true });
  const created = loadState().codexReview;
  writeFileSync(PATHS.state, damaged);
  updateState((s) => void (s.plansByDay.d = 1));
  out.refuseUnreadable = { threw: error !== "", kept, arrayRefused, afterRefusal, created, plain: loadState().plansByDay, leftovers: leftovers() };
}
out.lockGone = !existsSync(PATHS.stateLock);
console.log(JSON.stringify(out));
