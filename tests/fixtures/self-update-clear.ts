// `agentctl self-update --clear` against the tick lock (clearSelfUpdate in src/selfupdate.ts), on the scratch state
// folder in AGENT_HOME; prints what it saw as JSON for tests/selfupdate.test.ts. A separate process because PATHS is
// fixed when src/config is first imported, and bun test shares modules between test files.
import { existsSync, mkdirSync, readFileSync, rmdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { PATHS } from "../../src/config";
import { clearSelfUpdate } from "../../src/selfupdate";
import { ensureDirs, loadState, releaseTickLock, saveState, tryTickLock, withTickLock } from "../../src/store";

if (!process.env.AGENT_HOME?.startsWith(tmpdir())) {
  console.error("self-update-clear: run only with AGENT_HOME set to a scratch folder");
  process.exit(2);
}
ensureDirs();

const B = "b".repeat(40);
const A = "a".repeat(40);
const held = { target: B, since: "2026-12-08T09:00:00.000Z", checkedAt: "2026-12-08T09:00:00.000Z" };
const seed = (selfUpdate: unknown) => saveState({ repos: {}, plansByDay: {}, selfUpdate } as never);
const raw = () => readFileSync(PATHS.state, "utf8");
const ON = { selfUpdate: true };
const out: Record<string, unknown> = {};

// 1. A tick holds the lock for the whole wait: nothing changes, and the tick's lock stays.
{
  seed(held);
  mkdirSync(PATHS.tickLock);
  const before = raw();
  const started = Date.now();
  const r = await clearSelfUpdate(ON, 300);
  out.busy = { ...r, unchanged: raw() === before, ms: Date.now() - started, lockKept: existsSync(PATHS.tickLock) };
  if (existsSync(PATHS.tickLock)) rmdirSync(PATHS.tickLock);
}

// 2. The lock is free: released as before, and the lock is let go.
{
  seed(held);
  const r = await clearSelfUpdate(ON, 300);
  out.free = { ...r, selfUpdate: loadState().selfUpdate, lockGone: !existsSync(PATHS.tickLock) };
}

// 3. The tick finishes during the wait: then it's released.
{
  seed(held);
  mkdirSync(PATHS.tickLock);
  const tickEnds = new Promise<void>((done) => setTimeout(() => (rmdirSync(PATHS.tickLock), done()), 200));
  const r = await clearSelfUpdate(ON, 5_000);
  await tickEnds;
  out.waited = { ...r, released: loadState().selfUpdate?.released, lockGone: !existsSync(PATHS.tickLock) };
}

// 4. A lock left by a crashed tick (over 15 min old) is taken over.
{
  seed(held);
  mkdirSync(PATHS.tickLock);
  const old = new Date(Date.now() - 20 * 60_000);
  utimesSync(PATHS.tickLock, old, old);
  const r = await clearSelfUpdate(ON, 300);
  out.stale = { ...r, released: loadState().selfUpdate?.released, lockGone: !existsSync(PATHS.tickLock) };
}

// 5. selfUpdate off: a kept interrupted update is removed, and the empty record with it.
{
  seed({ updating: { from: A, to: B, at: "2026-12-08T09:00:00.000Z" } });
  const r = await clearSelfUpdate({ selfUpdate: false }, 300);
  out.off = { ...r, hasRecord: "selfUpdate" in loadState() };
}

// 6. withTickLock lets go of the lock when its function throws.
{
  let threw = false;
  try {
    await withTickLock(() => {
      throw new Error("boom");
    }, 300);
  } catch {
    threw = true;
  }
  out.throws = { threw, lockGone: !existsSync(PATHS.tickLock) };
}

// 7. A fresh lock is never removed, and stale-lock recovery leaves no recovery lock behind.
{
  mkdirSync(PATHS.tickLock);
  const taken = tryTickLock();
  out.fresh = { taken, kept: existsSync(PATHS.tickLock), recoverLeft: existsSync(`${PATHS.tickLock}.recover`) };
  rmdirSync(PATHS.tickLock);
}

// 8. A holder whose lock was taken over as stale doesn't remove the new holder's lock when it lets go of its own.
{
  tryTickLock();
  const old = new Date(Date.now() - 20 * 60_000);
  utimesSync(PATHS.tickLock, old, old);
  // Another process takes it over: removes the stale folder and makes its own.
  rmdirSync(PATHS.tickLock);
  mkdirSync(PATHS.tickLock);
  const fresh = new Date(Date.now() + 5_000);
  utimesSync(PATHS.tickLock, fresh, fresh);
  releaseTickLock();
  out.overrun = { otherKept: existsSync(PATHS.tickLock), recoverLeft: existsSync(`${PATHS.tickLock}.recover`) };
  rmdirSync(PATHS.tickLock);
}

console.log(JSON.stringify(out));
