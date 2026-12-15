// Runs pump ticks (tick()) whose pass throws, then completes, on the scratch state folder in AGENT_HOME, and prints
// what each step left behind (state.tickFailure, pump.log, the tick lock, what tick() threw) as JSON for
// tests/tick.test.ts. A separate process because PATHS is fixed when src/config is first imported, and bun test shares
// modules between test files. The passes are the real tickOnce with its outside calls faked, or stand-ins.
import { existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PATHS, readConfig, type Config } from "../../src/config";
import { tick, tickOnce, type TickIO, type TickPass } from "../../src/pump";
import type { SelfUpdateIO } from "../../src/selfupdate";
import { ensureDirs, loadState, saveJob, type Job, type RepoInfo } from "../../src/store";

const home = process.env.AGENT_HOME ? resolve(process.env.AGENT_HOME) : "";
if (!home.startsWith(join(tmpdir(), "/")) || (existsSync(home) && readdirSync(home).length)) {
  console.error("tick-failure: run only with AGENT_HOME set to a new, empty scratch folder");
  process.exit(2);
}

ensureDirs();
const LOG = join(PATHS.logs, "pump.log");
const RATE_LIMIT = [
  "gh search issues --owner o --label agent:ready --state open --json repository,number failed (1): HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again; see https://docs.github.com/rest/overview/rate-limits-for-the-rest-api for more. (https://api.github.com/search/issues?q=secret-query) request ID ABCD:1234",
  "second line of gh's stderr",
].join("\n");

const cfg: Config = { ...readConfig(undefined, null, null), owners: ["o"], grindDir: "/x", includeSelf: true, selfUpdate: false, maxWorkers: 3, minFreeMemMb: 1500, memPerWorkerMb: 500 };
const REPOS: RepoInfo[] = [{ slug: "o/a", localPath: "/x/o/a", defaultBranch: "main", hasWorkflows: false, pushedAt: "2026-12-02T00:00:00Z", eligible: true }];
/** tickOnce's outside calls, faked; GitHub's issue search fails the way the live machine's did. */
const io: TickIO = {
  loadConfig: () => cfg,
  selfUpdateTick: async () => ({ action: "off" }),
  realSelfUpdateIO: () => ({}) as SelfUpdateIO,
  liveCheckoutTick: async () => "recent",
  claudeLogin: () => ({ state: "ok" }),
  t3Schedules: () => ({}),
  syncAnswers: () => [],
  sweepWorktrees: () => ({ removed: [], failed: [] }),
  readWebhook: () => "https://hooks.example.test/secret-token",
  reap: () => {},
  reconcileUmbrellas: () => [],
  reconcileRoadmaps: () => [],
  allRepos: () => REPOS,
  fetchQuota: async () => ({ state: "normal", maxWorkers: 3, teamAllowed: false, codexReview: true, detail: "test reading" }),
  memAvailableMb: () => 8000,
  searchOpenIssuesByLabels: () => {
    throw new Error(RATE_LIMIT);
  },
  issueView: () => null,
  viewIssue: () => null,
  prsForHead: () => [],
  syncLocalCheckout: () => ({ status: "in-sync", detail: "", ahead: 0, behind: 0, blocking: false }),
  pendingCounts: () => ({}),
  urgentPending: () => new Set<string>(),
  launchAll: async () => ({ launched: 0, held: -1 }),
  editLabels: () => {},
  comment: () => {},
};
const rateLimited: TickPass = (dryRun) => tickOnce(dryRun, io);
const fine: TickPass = async () => false;
/** The real tickOnce, with the config or some outside calls changed from those above. */
const passWith = (over: Partial<TickIO>, cfgOver: Partial<Config> = {}): TickPass => (dryRun) =>
  tickOnce(dryRun, { ...io, loadConfig: () => ({ ...cfg, ...cfgOver }), ...over });
const searchOk: Partial<TickIO> = { searchOpenIssuesByLabels: (_scopes, labels) => new Map(labels.map((l) => [l, []])) };
const busyJob: Job = {
  id: "20261203-0000-implement-a-99-busy", mode: "implement", repo: "o/a", issue: 99, defaultBranch: "main", status: "running", attempt: 1,
  quotaState: "normal", teamAllowed: false, codexReview: true, createdAt: new Date().toISOString(), startedAt: new Date().toISOString(),
  heartbeatAt: new Date().toISOString(), notes: [],
};

const logLines = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean) : []);
/** One tick; what it threw, and what it left behind. */
async function step(pass: TickPass, opts: { dryRun?: boolean } = {}) {
  const before = logLines().length;
  let threw: string | null = null;
  try {
    // No T3 worktree prune: the real one would scan this machine's ~/.t3.
    await tick(opts, pass, () => {});
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e);
  }
  const state = loadState();
  return {
    threw,
    tickFailure: state.tickFailure ?? null,
    hasKey: "tickFailure" in state,
    log: logLines().slice(before).map((l) => l.replace(/^\S+ /, "")),
    lockLeft: existsSync(PATHS.tickLock),
  };
}

const out: Record<string, unknown> = {};
out.dryRun = await step(rateLimited, { dryRun: true });
out.first = await step(rateLimited);
// Keep the failures' timestamps apart, so since and lastAt differ.
await Bun.sleep(5);
out.second = await step(rateLimited);
await Bun.sleep(5);
out.third = await step(async () => {
  throw "not an Error";
});
// A pass whose search failed and that then ends early still completes (status and state saved), but it records the
// failure: it doesn't clear it. Each early end in turn, the run going on.
writeFileSync(PATHS.paused, "now");
out.pausedPass = await step(rateLimited);
rmSync(PATHS.paused);
await Bun.sleep(5);
saveJob(busyJob);
out.slotsBusyPass = await step(passWith({}, { maxWorkers: 1 }));
rmSync(join(PATHS.jobs, `${busyJob.id}.json`));
await Bun.sleep(5);
out.quotaExhaustedPass = await step(passWith({ fetchQuota: async () => ({ state: "exhausted", maxWorkers: 0, teamAllowed: false, codexReview: true, detail: "weekly budget used up" }) }));
await Bun.sleep(5);
out.maxWorkersZeroPass = await step(passWith({}, { maxWorkers: 0 }));
await Bun.sleep(5);
out.holdPass = await step(passWith({ selfUpdateTick: async () => ({ action: "hold", decision: "holding launches to update to bbbbbbb" }) }));
await Bun.sleep(5);
out.lowMemoryPass = await step(passWith({ memAvailableMb: () => 1000 }));
out.statusAfterLowMemory = JSON.parse(readFileSync(PATHS.status, "utf8"));
// A pass whose search succeeds ends the run, though it too ends early (paused).
writeFileSync(PATHS.paused, "now");
out.pausedSearchOk = await step(passWith(searchOk));
rmSync(PATHS.paused);
// A pass that completes normally clears it too, and a dry run doesn't.
await step(rateLimited);
out.dryRunAfter = await step(fine, { dryRun: true });
out.completed = await step(fine);
// A pass completes, a kick starts another, and that one throws: a new run of failures, not the old one continued.
await step(rateLimited);
await Bun.sleep(5);
// The kick is written as kick() writes it, right as the pass starts, and its mtime is then set a second before the
// pass: the worst case of the kernel's coarse file clock. tick() reads the kick's time from the contents, so the
// kicked pass still runs, with no wait for timestamps to line up.
let kickedPasses = 0;
out.kickedFailure = await step(async () => {
  if (++kickedPasses === 1) {
    writeFileSync(PATHS.kick, new Date().toISOString());
    const lagging = new Date(Date.now() - 1000);
    utimesSync(PATHS.kick, lagging, lagging);
    return false;
  }
  throw new Error("second pass failed");
});
out.kickedPasses = kickedPasses;
out.recordedText = [readFileSync(PATHS.state, "utf8"), logLines().join("\n")].join("\n");
console.log(JSON.stringify(out));
