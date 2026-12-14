// Runs the pump's tick pass (tickOnce) against fake config, GitHub, git, quota, memory, self-update and webhook, on
// the scratch state folder in AGENT_HOME, and prints what each scenario left behind as JSON for tests/tick.test.ts.
// A separate process because PATHS is fixed when src/config is first imported, and bun test shares modules between
// test files. State, job records and the files under PATHS are real.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readClaudeLogin } from "../../src/claudelogin";
import { PATHS, readConfig, type Config } from "../../src/config";
import { syncAnswers as realSyncAnswers, type SyncAnswersIO } from "../../src/decisions";
import type { IssueRef } from "../../src/github";
import { liveCheckoutTick } from "../../src/livecheckout";
import type { LocalSync } from "../../src/localsync";
import { launchAll, reap, tickOnce, type LaunchIO, type TickIO } from "../../src/pump";
import type { QuotaView } from "../../src/quota";
import { reconcileRoadmaps } from "../../src/roadmap";
import type { Launch } from "../../src/select";
import { checkT3Schedules } from "../../src/t3schedules";
import { OLD_DIGEST_PROMPT, t3Fixture } from "./t3-schedules-db";
import { reconcileUmbrellas, type UmbrellaIO } from "../../src/stack";
import type { SelfUpdateIO, SelfUpdateOutcome } from "../../src/selfupdate";
import { dayKey, ensureDirs, listJobs, recordWebhookFailure, repoState, saveJob, updateState, type Job, type RepoInfo, type State } from "../../src/store";

// Each scenario deletes state, status, the pause marker and job records, so only ever in a folder made for this run.
// Resolved first, as PATHS resolves it, so `..` can't lead out of the temp folder.
const home = process.env.AGENT_HOME ? resolve(process.env.AGENT_HOME) : "";
if (!home.startsWith(join(tmpdir(), "/")) || (existsSync(home) && readdirSync(home).length)) {
  console.error("tick-pass: run only with AGENT_HOME set to a new, empty scratch folder");
  process.exit(2);
}

ensureDirs();
const URL = "https://hooks.example.test/secret-token";
const NOW = Date.now();
const HOUR = 3_600_000;
// The repo's own defaults, with nothing read from this machine. includeSelf keeps selection from asking git for this repo's remotes.
const baseCfg = (): Config => ({ ...readConfig(undefined, null, null), owners: ["o"], grindDir: "/x", includeSelf: true, selfUpdate: false, maxWorkers: 3, minFreeMemMb: 1500, memPerWorkerMb: 500 });
const repo = (slug: string, pushedAt: string): RepoInfo => ({ slug, localPath: `/x/${slug}`, defaultBranch: "main", hasWorkflows: false, pushedAt, eligible: true });
const REPOS = [repo("o/a", "2026-12-02T00:00:00Z"), repo("o/b", "2026-12-01T00:00:00Z")];
const issue = (r: string, number: number, label: string | string[], createdAt: string): IssueRef =>
  ({ repo: r, number, title: `i${number}`, labels: [label].flat(), createdAt, updatedAt: createdAt, url: `https://github.test/${r}/issues/${number}` }) as IssueRef;
const quota = (over: Partial<QuotaView> = {}): QuotaView => ({ state: "normal", maxWorkers: 3, teamAllowed: false, codexReview: true, detail: "test reading", ...over });
// A week on track to finish well under budget, so new improvement ideas (plan launches) are allowed.
const goodWeek = { used: 10, resetsAt: NOW + 84 * HOUR, windowSec: 7 * 86_400, budget: 80 };
const sync = (status: LocalSync["status"], blocking = false): LocalSync => ({ status, detail: `${status} (fake)`, ahead: 0, behind: 0, blocking });
const runningJob = (id: string, repoSlug: string): Job => ({
  id, mode: "implement", repo: repoSlug, issue: 99, defaultBranch: "main", status: "running", attempt: 1, quotaState: "normal", teamAllowed: false,
  codexReview: true, createdAt: new Date(NOW).toISOString(), startedAt: new Date(NOW).toISOString(), heartbeatAt: new Date(NOW).toISOString(), notes: [],
});

const LOG = join(PATHS.logs, "pump.log");
const logLines = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean) : []);

type Scenario = {
  cfg?: Partial<Config>;
  io?: Partial<TickIO>;
  state?: State;
  paused?: boolean;
  jobs?: Job[];
  /** Job record files written as they are, e.g. one that isn't valid JSON. */
  rawJobFiles?: Record<string, string>;
  issues?: Record<string, IssueRef[]>;
  dryRun?: boolean;
  /** The pass's time (Date.now() during it), instead of the real one. */
  at?: number;
  /** Go on from the state folder the previous scenario left, instead of a fresh one. */
  keep?: boolean;
};

/** A fresh state folder, then one pass with every outside call faked and recorded. */
async function run(s: Scenario) {
  for (const f of s.keep ? [PATHS.paused] : [PATHS.state, PATHS.status, PATHS.paused]) rmSync(f, { force: true });
  if (!s.keep) for (const f of readdirSync(PATHS.jobs)) rmSync(join(PATHS.jobs, f), { force: true });
  if (s.state) writeFileSync(PATHS.state, JSON.stringify(s.state));
  if (s.paused) writeFileSync(PATHS.paused, "now");
  for (const j of s.jobs ?? []) saveJob(j);
  for (const [f, text] of Object.entries(s.rawJobFiles ?? {})) writeFileSync(join(PATHS.jobs, f), text);
  const stateBefore = existsSync(PATHS.state) ? readFileSync(PATHS.state, "utf8") : null;
  const logBefore = logLines().length;
  const cfg = { ...baseCfg(), ...s.cfg };
  const calls: string[] = [];
  const launchCalls: Launch[][] = [];
  const syncCalls: { repo: string; checkOnly: boolean }[] = [];
  const issueViews: string[] = [];
  const searches: { scopes: string[]; labels: string[] }[] = [];
  const answersFrom: (IssueRef[] | null)[] = [];
  const labelEdits: string[] = [];
  const comments: string[] = [];
  const rec = <F extends (...a: any[]) => any>(name: string, f: F): F => ((...a: any[]) => (calls.push(name), f(...a))) as F;
  const defaults: TickIO = {
    loadConfig: () => cfg,
    selfUpdateTick: async (): Promise<SelfUpdateOutcome> => ({ action: "off" }),
    realSelfUpdateIO: () => ({}) as SelfUpdateIO,
    liveCheckoutTick: async () => "recent",
    claudeLogin: () => ({ state: "ok" }),
    t3Schedules: () => ({}),
    syncAnswers: () => [],
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    readWebhook: () => URL,
    reap: () => {},
    reconcileUmbrellas: () => [],
    reconcileRoadmaps: () => [],
    allRepos: () => REPOS,
    fetchQuota: async () => quota(),
    memAvailableMb: () => 8000,
    // GitHub's answer, per label: the scenario's issues for that label in these scopes (an owner, or one repo's slug).
    searchOpenIssuesByLabels: (scopes, labels) =>
      new Map(labels.map((l) => [l, (s.issues?.[l] ?? []).filter((i) => scopes.some((x) => (x.includes("/") ? i.repo === x : i.repo.startsWith(`${x}/`))))])),
    issueView: () => null,
    viewIssue: () => null,
    prsForHead: () => [],
    syncLocalCheckout: () => sync("in-sync"),
    pendingCounts: () => ({}),
    urgentPending: () => new Set<string>(),
    launchAll: async (_cfg, _state, launches) => ({ launched: launches.length, held: -1 }),
    editLabels: () => {},
    comment: () => {},
  };
  const merged = { ...defaults, ...s.io };
  const io = Object.fromEntries(Object.entries(merged).map(([k, f]) => [k, rec(k, f as (...a: any[]) => any)])) as TickIO;
  // Argument-level records for the calls the tests look into.
  const search = io.searchOpenIssuesByLabels;
  io.searchOpenIssuesByLabels = (scopes, labels) => (searches.push({ scopes, labels }), search(scopes, labels));
  const syncAnswers = io.syncAnswers;
  io.syncAnswers = (c, st, open) => (answersFrom.push(open ?? null), syncAnswers(c, st, open));
  const issueView = io.issueView;
  io.issueView = (r, n) => (issueViews.push(`${r}#${n}`), issueView(r, n));
  const syncLocal = io.syncLocalCheckout;
  io.syncLocalCheckout = (r, c, checkOnly) => (syncCalls.push({ repo: r.slug, checkOnly: !!checkOnly }), syncLocal(r, c, checkOnly));
  const editLabels = io.editLabels;
  io.editLabels = (r, n, add, remove = []) => (labelEdits.push(`${r}#${n} +${add.join(",")} -${remove.join(",")}`), editLabels(r, n, add, remove));
  const comment = io.comment;
  io.comment = (r, n, body) => (comments.push(`${r}#${n} ${body}`), comment(r, n, body));
  const launchAll = io.launchAll;
  io.launchAll = (c, st, launches, q, w, rs) => (launchCalls.push(launches), launchAll(c, st, launches, q, w, rs));

  // A dry run prints its status instead of writing it; keep that off this fixture's own output.
  const printed: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
  let ret: boolean | null = null;
  let threw: string | null = null;
  const realNow = Date.now;
  if (s.at !== undefined) Date.now = () => s.at!;
  try {
    ret = await tickOnce(!!s.dryRun, io);
  } catch (e) {
    threw = (e as Error).message;
  } finally {
    console.log = log;
    Date.now = realNow;
  }
  const read = (p: string) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null);
  return {
    ret,
    threw,
    status: read(PATHS.status),
    state: read(PATHS.state),
    stateUnchanged: (existsSync(PATHS.state) ? readFileSync(PATHS.state, "utf8") : null) === stateBefore,
    log: logLines().slice(logBefore).map((l) => l.replace(/^\S+ /, "")),
    printed: printed.length ? JSON.parse(printed.join("\n")) : null,
    calls,
    launches: launchCalls,
    syncs: syncCalls,
    issueViews,
    searches,
    answersFrom,
    labelEdits,
    comments,
    jobs: Object.fromEntries(listJobs().map((j) => [j.id, j.status])),
  };
}

// Each early-return scenario also sets up the next check's condition, so it fails if its own check moves below that one.
const busy = { cfg: { maxWorkers: 1 }, jobs: [runningJob("20261203-0000-implement-a-99-busy", "o/a")] };
const lowMem = { io: { memAvailableMb: () => 1000 } };
const out: Record<string, unknown> = {};

out.updated = await run({
  paused: true,
  io: { selfUpdateTick: async () => ({ action: "updated", from: "a".repeat(40), to: "b".repeat(40), decision: "updated aaaaaaa → bbbbbbb" }) },
});
out.hold = await run({
  ...busy,
  issues: { "agent:improvement": [issue("o/b", 2, "agent:improvement", "2026-11-01T00:00:00Z")] },
  io: { selfUpdateTick: async () => ({ action: "hold", decision: "holding launches to update to bbbbbbb" }) },
});
out.paused = await run({
  paused: true,
  io: { readWebhook: () => null, sweepWorktrees: () => ({ removed: [], failed: [{ path: "/w/stuck", jobId: "20261201-0000-implement-a-1-stuk", error: "EACCES" }] }) },
});
// Paused with a quota-unknown fault recorded two hours ago: the feed has since come back, or is still down (#100).
const OLD_UNKNOWN = new Date(NOW - 2 * HOUR).toISOString();
const pausedUnknown = { paused: true, state: { repos: {}, plansByDay: {}, quotaUnknownSince: OLD_UNKNOWN } as State };
out.pausedQuotaKnown = await run({ ...pausedUnknown });
out.pausedQuotaUnknown = await run({ ...pausedUnknown, io: { fetchQuota: async () => quota({ state: "unknown", maxWorkers: 1, detail: "dashboard unreachable" }) } });
out.pausedQuotaUnknownNew = await run({ paused: true, io: { fetchQuota: async () => quota({ state: "unknown", maxWorkers: 1, detail: "dashboard unreachable" }) } });
out.pausedQuotaThrows = await run({ ...pausedUnknown, io: { fetchQuota: async () => { throw new Error("review.proxyUrl.trim is not a function"); } } });
out.oldUnknown = OLD_UNKNOWN as unknown;
// The digest's record (#145): the first pass notes when it started looking for one, and a digest that runs mid-pass keeps
// its record through the pass's own saves.
const DIGEST_AT = new Date(NOW - 1000).toISOString();
const digestRuns: Partial<TickIO> = {
  sweepWorktrees: () => {
    updateState((st) => void (st.digest = { lastAt: DIGEST_AT }));
    return { removed: [], failed: [] };
  },
};
const digestState = (digest: State["digest"]): State => ({ repos: {}, plansByDay: {}, digest });
out.digest = {
  now: NOW,
  ranAt: DIGEST_AT,
  first: await run({ at: NOW }),
  later: await run({ at: NOW + HOUR, keep: true }),
  recorded: await run({ state: digestState({ lastAt: DIGEST_AT }) }),
  dryRun: await run({ dryRun: true, state: { repos: {}, plansByDay: {} } }),
  midPass: await run({ io: digestRuns }),
  midPassOld: await run({ io: digestRuns, state: digestState({ lastAt: new Date(NOW - 48 * HOUR).toISOString() }) }),
};
out.noWebhook = await run({ ...busy, io: { readWebhook: () => null } });
out.slotsBusy = await run({ ...busy, io: { ...lowMem.io } });
out.quotaExhausted = await run({ io: { ...lowMem.io, fetchQuota: async () => quota({ state: "exhausted", maxWorkers: 0, detail: "weekly budget used up" }) } });
out.maxWorkersZero = await run({ cfg: { maxWorkers: 0 }, io: { ...lowMem.io } });
out.lowMemory = await run({ ...lowMem, issues: { "agent:improvement": [issue("o/b", 2, "agent:improvement", "2026-11-01T00:00:00Z")] } });
out.quotaUnknown = await run({ ...busy, io: { fetchQuota: async () => quota({ state: "unknown", maxWorkers: 1, detail: "dashboard unreachable" }) } });

// Re-selection: o/a's last filed improvement is still open and not stacked, so its plan turn goes to o/b instead.
out.planBlocked = await run({
  state: { repos: { "o/a": { lastPlanIssue: 5 } }, plansByDay: {} },
  io: {
    fetchQuota: async () => quota({ week: goodWeek }),
    issueView: (r, n) => (r === "o/a" && n === 5 ? { state: "OPEN", labels: ["agent:improvement"], title: "i5", url: "" } : null),
  },
});
// Re-selection with two plans a pass: o/a's last issue is closed and o/c's is stacked, so both keep their turns, but
// o/b's (ranked second) is still open and unstacked, so its turn goes to o/c. Each issue is viewed once in the pass.
out.planBlockedSecond = await run({
  cfg: { maxConcurrentPlans: 2 },
  state: { repos: { "o/a": { lastPlanIssue: 5 }, "o/b": { lastPlanIssue: 6 }, "o/c": { lastPlanIssue: 7 } }, plansByDay: {} },
  io: {
    allRepos: () => [...REPOS, repo("o/c", "2026-11-30T00:00:00Z")],
    fetchQuota: async () => quota({ week: goodWeek }),
    issueView: (r, n) =>
      r === "o/a" ? { state: "CLOSED", labels: ["agent:improvement"], title: `i${n}`, url: "" }
      : r === "o/b" ? { state: "OPEN", labels: ["agent:improvement"], title: `i${n}`, url: "" }
      : { state: "OPEN", labels: ["agent:improvement", "agent:stacked"], title: `i${n}`, url: "" },
  },
});
// A failed read of o/a's last issue (null) isn't kept: when o/b's open issue forces a re-selection, o/a#5 is asked again.
let aReads = 0;
out.planViewRetry = await run({
  cfg: { maxConcurrentPlans: 2 },
  state: { repos: { "o/a": { lastPlanIssue: 5 }, "o/b": { lastPlanIssue: 6 } }, plansByDay: {} },
  io: {
    allRepos: () => [...REPOS, repo("o/c", "2026-11-30T00:00:00Z")],
    fetchQuota: async () => quota({ week: goodWeek }),
    issueView: (r, n) =>
      r === "o/a" ? (++aReads === 1 ? null : { state: "CLOSED", labels: ["agent:improvement"], title: `i${n}`, url: "" })
      : { state: "OPEN", labels: ["agent:improvement"], title: `i${n}`, url: "" },
  },
});
// Re-selection: o/a's local checkout has diverged from origin, so the next improvement in line (o/b) launches.
out.syncBlocking = await run({
  cfg: { maxWorkers: 1 },
  issues: { "agent:improvement": [issue("o/a", 1, "agent:improvement", "2026-11-01T00:00:00Z"), issue("o/b", 2, "agent:improvement", "2026-11-02T00:00:00Z")] },
  io: { syncLocalCheckout: (r) => (r.slug === "o/a" ? sync("diverged", true) : sync("in-sync")) },
});

const twoImpls = { "agent:improvement": [issue("o/a", 1, "agent:improvement", "2026-11-01T00:00:00Z"), issue("o/b", 2, "agent:improvement", "2026-11-02T00:00:00Z")] };
const oldDay = dayKey(new Date(NOW - 20 * 86_400_000));
const recentDay = dayKey(new Date(NOW - 3 * 86_400_000));
out.refused = await run({
  issues: twoImpls,
  io: {
    launchAll: async (_c, state) => {
      recordWebhookFailure(state, URL, 404, "hook_not_found");
      return { launched: 0, held: 1 };
    },
  },
});
out.launched = await run({
  issues: twoImpls,
  state: { repos: {}, plansByDay: { [oldDay]: 4, [recentDay]: 2 } },
});
// The live-checkout check, for real, on a fake checkout 3 commits behind origin: it records the spell and the pass goes on.
const HEAD = "1".repeat(40);
const TIP = "2".repeat(40);
const behindGit = async (args: string[]) => {
  const a = args.join(" ");
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  if (a === "symbolic-ref --short -q HEAD") return ok("main\n");
  if (a === "ls-remote --symref origin HEAD") return ok(`ref: refs/heads/main\tHEAD\n${TIP}\tHEAD\n`);
  if (a === "rev-parse --verify HEAD^{commit}") return ok(`${HEAD}\n`);
  if (a === "status --porcelain --untracked-files=no") return ok("");
  if (args[0] === "cat-file" || args[0] === "merge-base") return ok();
  if (args[0] === "rev-list") return ok("3\n");
  throw new Error(`unexpected git ${a}`);
};
const liveIO = () => ({ git: behindGit, paused: () => false, log: () => {}, now: () => NOW }) as unknown as SelfUpdateIO;
out.liveBehind = await run({
  issues: twoImpls,
  state: { repos: {}, plansByDay: { [oldDay]: 4, [recentDay]: 2 } },
  io: { realSelfUpdateIO: liveIO, liveCheckoutTick },
});
// A live-checkout check that throws (it shouldn't) changes nothing about the pass: same launches as `launched`.
out.liveThrows = await run({
  issues: twoImpls,
  state: { repos: {}, plansByDay: { [oldDay]: 4, [recentDay]: 2 } },
  io: { liveCheckoutTick: async () => { throw new Error("boom: live checkout"); } },
});
out.dryRun = await run({
  dryRun: true,
  paused: true,
  state: { repos: {}, plansByDay: { [oldDay]: 4 } },
  issues: twoImpls,
  io: { readWebhook: () => null },
});
// Another writer (a job finishing) saves to state.json while the pass runs; the pass's own save keeps it.
out.merge = await run({
  issues: twoImpls,
  state: { repos: { "o/b": { lastPlanIssue: 7 } }, plansByDay: {} },
  io: {
    fetchQuota: async () => quota({ state: "unknown", maxWorkers: 3, detail: "dashboard unreachable" }),
    launchAll: async (_c, _s, launches) => {
      updateState((s) => {
        repoState(s, "o/b").lastPlanIssue = 42;
        repoState(s, "o/z").cooldownUntil = "2026-12-31T00:00:00.000Z";
      });
      return { launched: launches.length, held: -1 };
    },
  },
});

// The pass's one search fails: the pass throws once it needs the launch labels, after saving what it did so far
// (here the reaper's cooldown).
out.searchFailed = await run({
  io: {
    searchOpenIssuesByLabels: () => {
      throw new Error("HTTP 403: secondary rate limit");
    },
    reap: (_c, state) => void (repoState(state, "o/a").cooldownUntil = "2026-12-31T00:00:00.000Z"),
  },
});

// The pass's one search fails and the pass then ends early: it still writes its status and saves its state (the
// sweep's stuck worktree, the reaper's cooldown), then throws the search's error so tick() records it.
const searchDown: Partial<TickIO> = {
  searchOpenIssuesByLabels: () => {
    throw new Error("HTTP 403: secondary rate limit");
  },
  sweepWorktrees: () => ({ removed: [], failed: [{ path: "/w/stuck", jobId: "20261201-0000-implement-a-1-stuk", error: "EACCES" }] }),
  reap: (_c, state) => void (repoState(state, "o/a").cooldownUntil = "2026-12-31T00:00:00.000Z"),
};
out.searchFailedPaused = await run({ paused: true, io: searchDown });
out.searchFailedSlotsBusy = await run({ ...busy, io: { ...lowMem.io, ...searchDown } });

// A pass that throws after the reaper, from each place that can: it still saves what it did so far. The reaper put
// a plan cooldown on o/r (saved only in memory, as reap() does), and the error still reaches the caller unchanged.
const reaped: Partial<TickIO> = { reap: (_c, state) => void (repoState(state, "o/r").cooldownUntil = "2026-12-31T00:00:00.000Z") };
const boom = (what: string) => () => {
  throw new Error(`${what} failed`);
};
// The launch labels searched again (a decision issue changed since the last look), and that second search fails.
let searchesSoFar = 0;
out.throwResearch = await run({
  issues: { "agent:decision": [issue("o/a", 7, "agent:decision", "2026-11-03T00:00:00Z")], ...twoImpls },
  io: {
    ...reaped,
    searchOpenIssuesByLabels: (_scopes, labels) => {
      if (++searchesSoFar > 1) throw new Error("launch label search failed");
      return new Map(labels.map((l) => [l, l === "agent:decision" ? [issue("o/a", 7, "agent:decision", "2026-11-03T00:00:00Z")] : []]));
    },
  },
});
// The check on a plan's repo's last filed issue fails.
out.throwIssueView = await run({
  state: { repos: { "o/a": { lastPlanIssue: 5 }, "o/b": { lastPlanIssue: 6 } }, plansByDay: {} },
  io: { ...reaped, fetchQuota: async () => quota({ week: goodWeek }), issueView: boom("issueView") },
});
// Syncing the owner's local checkout fails.
out.throwSync = await run({ issues: twoImpls, io: { ...reaped, syncLocalCheckout: boom("syncLocalCheckout") } });
// The real launchAll: a plan launches, then labelling the second launch's repo fails. Meanwhile another writer saves
// to state.json, and the pass's save keeps that too, under o/a as well, which the pass itself added.
let ensured = 0;
const launchIO: LaunchIO = {
  fetch: async () => new Response("{}", { status: 200 }),
  editLabels: () => {},
  ensureLabels: () => {
    if (++ensured < 2) return null;
    updateState((s) => {
      repoState(s, "o/b").lastPlanIssue = 42;
      repoState(s, "o/a").lastPlanIssue = 43;
    });
    throw new Error("ensureLabels failed");
  },
};
out.throwLaunch = await run({
  state: { repos: { "o/b": { lastPlanIssue: 7 } }, plansByDay: {} },
  issues: twoImpls,
  io: {
    ...reaped,
    launchAll: (c, st, _launches, q, w, rs) =>
      launchAll(c, st, [{ mode: "plan", repo: "o/a", reason: "plan turn" }, { mode: "implement", repo: "o/b", issue: 2, reason: "improvement" }], q, w, rs, launchIO),
  },
});
// A dry run that throws writes nothing.
out.throwDryRun = await run({
  dryRun: true,
  state: { repos: {}, plansByDay: {} },
  issues: twoImpls,
  io: { ...reaped, syncLocalCheckout: boom("syncLocalCheckout") },
});

// One pass reads every label from one search per owner, and hands each bucket on unchanged, issues carrying several
// agent labels included: in both improvements and stacked, and a paused vision issue next to a paused non-vision one.
const decisionIssue = issue("o/a", 7, "agent:decision", "2026-11-03T00:00:00Z");
const both = issue("o/a", 1, ["agent:improvement", "agent:stacked"], "2026-11-01T00:00:00Z");
out.multiLabel = await run({
  // Looked at in an earlier pass and unchanged since, so there's no answer to record and nothing to search again.
  state: { repos: {}, plansByDay: {}, decisionSeen: { "o/a#7": "2026-11-03T00:00:00Z" } },
  issues: {
    "agent:decision": [decisionIssue],
    "agent:ready": [issue("o/b", 8, "agent:ready", "2026-11-04T00:00:00Z")],
    "agent:improvement": [both, issue("o/a", 10, "agent:improvement", "2026-11-05T00:00:00Z")],
    "agent:stacked": [both, issue("o/b", 3, "agent:stacked", "2026-11-02T00:00:00Z")],
    "agent:paused": [issue("o/b", 4, ["agent:vision", "agent:paused"], "2026-11-01T00:00:00Z"), issue("o/a", 9, "agent:paused", "2026-11-01T00:00:00Z")],
  },
});
// An issue that is both a decision and ready. Recording its answer closes it on GitHub (the fake drops it from what
// the next search returns), so the pass searches the launch labels again and doesn't launch it.
const decidedReady = issue("o/a", 7, ["agent:decision", "agent:ready"], "2026-11-03T00:00:00Z");
const otherReady = issue("o/b", 8, "agent:ready", "2026-11-04T00:00:00Z");
// o/a#7 as an earlier pass last saw it: unchanged since.
const seen7: State = { repos: {}, plansByDay: {}, decisionSeen: { "o/a#7": "2026-11-03T00:00:00Z" } };
const decidedIssues = () => ({ "agent:decision": [decidedReady], "agent:ready": [decidedReady, otherReady] });
const closing = (s: Scenario, key: string) => {
  for (const l of Object.keys(s.issues!)) s.issues![l] = s.issues![l]!.filter((i) => `${i.repo}#${i.number}` !== key);
};
const decided: Scenario = { issues: decidedIssues() };
decided.io = { syncAnswers: () => (closing(decided, "o/a#7"), ["o/a#7"]) };
out.decidedReady = await run(decided);
// An umbrella check that closes an issue does the same.
const umbrella: Scenario = { issues: decidedIssues(), state: seen7 };
umbrella.io = { reconcileUmbrellas: () => (closing(umbrella, "o/a#7"), ["o/a#7: closed, landed with umbrella #3"]) };
out.umbrellaClosed = await run(umbrella);
// Unchanged since the last look: one search, and the decision issue stays ready.
out.undecidedReady = await run({ issues: decidedIssues(), state: seen7 });
// Changed since the last look, but recording its answer failed after GitHub closed it: still searched again.
const failing: Scenario = { issues: decidedIssues() };
failing.io = { syncAnswers: () => (closing(failing, "o/a#7"), []) };
out.decideFailed = await run(failing);
// The answer sync threw partway: searched again.
out.syncFailed = await run({
  issues: decidedIssues(),
  io: {
    syncAnswers: () => {
      throw new Error("decide failed");
    },
  },
});
// An answer on o/a#7 that failed to record 10 min ago: its retry isn't due, so the issue isn't fetched and the pass searches
// once. 31 min ago: due, so it's retried (and fails again here) and the launch labels are searched again. The real
// syncAnswers, with GitHub faked, so what it records reaches state.json through the pass's commit.
const answerIO = (views: string[]): SyncAnswersIO => ({
  searchOpenIssues: () => [],
  recordedAnswer: () => undefined,
  viewIssue: (r, n) => (views.push(`${r}#${n}`), { number: n, title: "", body: "", state: "OPEN", url: "", labels: ["agent:decision"], comments: [{ author: "o", body: "B", createdAt: "" }] }),
  decide: () => {
    throw new Error("gh issue close 7 --repo o/a failed (1): HTTP 502");
  },
});
const failedAgo = (min: number): State => ({
  repos: {}, plansByDay: {}, decisionSeen: {},
  decisionFailures: { "o/a#7": { since: new Date(NOW - 3 * HOUR).toISOString(), lastAt: new Date(NOW - min * 60_000).toISOString(), count: 1, error: "can't read o/a#7" } },
});
for (const [name, min] of [["retryNotDue", 10], ["retryDue", 31]] as const) {
  const views: string[] = [];
  const o = await run({ issues: decidedIssues(), state: failedAgo(min), io: { syncAnswers: (c, st, open) => realSyncAnswers(c, st, open, answerIO(views), NOW) } });
  out[name] = { ...o, answerViews: views };
}
// The owner closed o/a#7 with the answer since the last pass: it's gone from the open list, so the sync looks at it once and
// records it. That frees o/a#1 (agent:needs-human), which the second search shows and this same pass launches.
const blocked = issue("o/a", 1, ["agent:improvement", "agent:needs-human"], "2026-11-01T00:00:00Z");
const closedWithAnswer: Scenario = { issues: { "agent:improvement": [blocked] }, state: seen7 };
const closedViews: string[] = [];
closedWithAnswer.io = {
  syncAnswers: (c, st, open) => realSyncAnswers(c, st, open, {
    ...answerIO(closedViews),
    viewIssue: (r, n) => ({ ...answerIO(closedViews).viewIssue(r, n)!, state: "CLOSED" }),
    decide: () => void (closedWithAnswer.issues!["agent:improvement"] = [{ ...blocked, labels: ["agent:improvement"] }]),
  }, NOW),
};
out.closedWithAnswer = { ...(await run(closedWithAnswer)), answerViews: closedViews };
// The same decision, but its repo is excluded now, or a failed look's retry isn't due: no look and no second search.
out.leftExcluded = await run({ cfg: { exclude: ["o/a"] }, state: seen7 });
out.leftNotDue = await run({ state: failedAgo(10) });
// A decision issue in an excluded repo, never looked at before: skipped, so it doesn't make every pass search again.
out.excludedDecision = await run({ cfg: { exclude: ["o/a"] }, issues: decidedIssues() });
// Two owners: one search for both, and each bucket holds both owners' issues.
out.twoOwners = await run({
  cfg: { owners: ["o", "p"] },
  issues: { "agent:improvement": [issue("o/b", 2, "agent:improvement", "2026-11-02T00:00:00Z"), issue("p/c", 5, "agent:improvement", "2026-11-01T00:00:00Z")] },
});
// A repo of another account listed in contributorRepos: searched by its slug, and its filed improvement launches.
out.contributor = await run({
  cfg: { contributorRepos: ["team/moot"] },
  io: { allRepos: () => [...REPOS, repo("team/moot", "2026-12-03T00:00:00Z")] },
  issues: { "agent:improvement": [issue("team/moot", 5, "agent:improvement", "2026-11-01T00:00:00Z")] },
});
// The same, with a decision issue changed in the contributor repo since the last look: the launch labels are searched again.
out.contributorRelabeled = await run({
  cfg: { contributorRepos: ["team/moot"] },
  issues: { "agent:decision": [issue("team/moot", 7, "agent:decision", "2026-11-03T00:00:00Z")] },
});

// The owner re-added agent:ready to two handed-off tasks (agent:review): the one whose job finished 30 minutes ago gets a
// follow-up launch; the one whose job finished 10 minutes ago waits for the recent-job window.
const doneTask = (id: string, repoSlug: string, n: number, minsAgo: number): Job => ({
  ...runningJob(id, repoSlug), mode: "task", issue: n, status: "done", finishedAt: new Date(NOW - minsAgo * 60_000).toISOString(),
});
out.followUp = await run({
  jobs: [doneTask("20261203-0000-task-a-7-done", "o/a", 7, 30), doneTask("20261203-0000-task-b-8-done", "o/b", 8, 10)],
  issues: { "agent:ready": [issue("o/a", 7, ["agent:ready", "agent:review"], "2026-11-01T00:00:00Z"), issue("o/b", 8, ["agent:ready", "agent:review"], "2026-11-01T00:00:00Z")] },
});

// The real roadmap check, with GitHub's issues read rate-limited (no data): the pass logs the failure, edits no vision
// issue and goes on to launch as usual.
const roadmapEdits: string[] = [];
out.roadmapRateLimited = { ...(await run({
  issues: twoImpls,
  io: {
    reconcileRoadmaps: (slugs, dryRun) =>
      reconcileRoadmaps(slugs, dryRun, {
        graphql: (q) =>
          q.includes("agent:vision")
            ? { data: { r0: { issues: { nodes: [{ number: 1, body: "## Roadmap\n\n1. **A.** #12 (📦 stacked)\n" }] } } }, errors: [] }
            : { data: null, errors: [] },
        readIssue: () => {
          throw new Error("no fresh read expected");
        },
        editBody: (slug, n) => void roadmapEdits.push(`${slug}#${n}`),
      }),
  },
})), roadmapEdits };

// Upkeep that keeps failing (#137): the real umbrella and roadmap checks, with GitHub faked, over passes on one state
// folder. Rate-limited for every repo, then o/b alone fails its umbrella read, o/b leaves the scope, and all works again.
const upkeepWrites: string[] = [];
type Answer = ReturnType<UmbrellaIO["graphql"]>;
const refused = (): Answer => ({ data: null, errors: [{ message: "gh: You have exceeded a secondary rate limit (https://docs.github.com/x)" }] });
const emptyLists = { labeled: { nodes: [] }, umbrellas: { nodes: [] }, stackMerged: { nodes: [] } };
const clean = (): Answer => ({ data: { r0: emptyLists, r1: emptyLists }, errors: [] });
const noVisions = (): Answer => ({ data: { r0: { issues: { nodes: [] } }, r1: { issues: { nodes: [] } } }, errors: [] });
const write = (what: string) => (): never => {
  upkeepWrites.push(what);
  throw new Error(`no ${what} expected`);
};
const upkeepIO = (umbrella: () => Answer, vision: () => Answer, over: Partial<TickIO> = {}): Partial<TickIO> => ({
  reconcileUmbrellas: (repos, cfg, dryRun, _io, report) =>
    reconcileUmbrellas(repos, cfg, dryRun, { graphql: umbrella, closeIssue: write("close"), stackAhead: write("stack"), visionIssue: write("vision"), editPr: write("edit"), createPr: write("create") }, report),
  reconcileRoadmaps: (slugs, dryRun, _io, report) => reconcileRoadmaps(slugs, dryRun, { graphql: vision, readIssue: write("read"), editBody: write("editBody") }, report),
  ...over,
});
const oneErrored = (): Answer => ({ data: { r0: emptyLists, r1: { ...emptyLists, labeled: null } }, errors: [{ path: ["r1", "labeled"], message: "Something went wrong" }] });
const onlyA = { allRepos: () => [REPOS[0]!, { ...REPOS[1]!, eligible: false }] };
const upkeepPass = (min: number, io: Partial<TickIO>, over: Scenario = {}) => run({ keep: min > 0, at: NOW + min * 60_000, issues: twoImpls, io, ...over });
out.upkeep = {
  first: await upkeepPass(0, upkeepIO(refused, refused)),
  second: await upkeepPass(90, upkeepIO(refused, refused)),
  third: await upkeepPass(180, upkeepIO(refused, refused)),
  dryRun: await upkeepPass(185, upkeepIO(clean, noVisions), { dryRun: true }),
  oneRepo: await upkeepPass(190, upkeepIO(oneErrored, noVisions)),
  gone: await upkeepPass(200, upkeepIO(clean, noVisions, onlyA)),
  failsAgain: await upkeepPass(210, upkeepIO(refused, noVisions)),
  works: await upkeepPass(220, upkeepIO(clean, noVisions)),
  writes: upkeepWrites,
  now: NOW,
} as unknown;

// Self-heal of agent:working (#110). o/a#1 still carries it two days after its job failed with attempts left (the finish
// couldn't remove it), so selection skipped it for good. o/b#2's job is running, o/a#3's ended 5 minutes ago (its finish
// may still be cleaning up), o/c#4's is still launched, and o/x is a repo the pump doesn't work in: those keep theirs.
// The edit is the one the lost cleanup meant: o/a#6 stalled on its last allowed attempt (maxAttempts 2), so it gets
// agent:needs-human and a note; o/d#7 is a task that finished done with its old agent:ready (no agent:review), which
// comes off too; o/d#8 is a handed-off task (agent:review) the owner re-approved, so its agent:ready stays.
const endedJob = (id: string, repoSlug: string, n: number, status: Job["status"], minsAgo: number): Job => ({
  ...runningJob(id, repoSlug), issue: n, status, createdAt: new Date(NOW - (minsAgo + 30) * 60_000).toISOString(), finishedAt: new Date(NOW - minsAgo * 60_000).toISOString(),
});
const working = (r: string, n: number, label = "agent:improvement") => issue(r, n, [label, "agent:working"], `2026-11-0${n}T00:00:00Z`);
const healJobs = () => [
  endedJob("20261206-0000-implement-a-1-fail", "o/a", 1, "failed", 2 * 24 * 60),
  { ...runningJob("20261208-0000-implement-b-2-busy", "o/b"), issue: 2 },
  endedJob("20261208-0000-implement-a-3-done", "o/a", 3, "done", 5),
  { ...runningJob("20261208-0000-implement-c-4-lnch", "o/c"), issue: 4, status: "launched" as const },
  endedJob("20261207-0000-implement-a-6-try1", "o/a", 6, "failed", 3 * 60),
  endedJob("20261207-0100-implement-a-6-try2", "o/a", 6, "stalled", 60),
  { ...endedJob("20261207-0200-task-d-7-done", "o/d", 7, "done", 60), mode: "task" as const },
  { ...endedJob("20261207-0300-task-d-8-done", "o/d", 8, "done", 60), mode: "task" as const },
];
const healIssues = () => ({
  "agent:improvement": [working("o/a", 1), working("o/b", 2), working("o/a", 3), working("o/c", 4), working("o/x", 5), working("o/a", 6)],
  "agent:ready": [working("o/d", 7, "agent:ready"), issue("o/d", 8, ["agent:ready", "agent:review", "agent:working"], "2026-11-08T00:00:00Z")],
  // The same issue in two buckets is cleared once.
  "agent:stacked": [working("o/a", 1, "agent:stacked")],
});
const healIO: Partial<TickIO> = {
  allRepos: () => [...REPOS, repo("o/c", "2026-11-30T00:00:00Z"), repo("o/d", "2026-11-29T00:00:00Z")],
  fetchQuota: async () => quota({ maxWorkers: 5 }),
  // The fresh read the heal makes before it removes a finished task's old agent:ready.
  issueView: (r, n) => (r === "o/d" && n === 7 ? { state: "OPEN", labels: ["agent:ready", "agent:working"], title: "i7", url: "" } : null),
};
const healCfg = { maxWorkers: 5, maxAttempts: 2 };
out.heal = await run({ cfg: healCfg, jobs: healJobs(), issues: healIssues(), io: healIO });
// The removal fails (gh rate-limited): logged, the pass goes on, and the issue stays skipped until a later tick clears it.
out.healFails = await run({
  cfg: healCfg,
  jobs: healJobs(),
  issues: healIssues(),
  io: { ...healIO, editLabels: () => { throw new Error("label edit on o/a#1 failed: HTTP 403: You have exceeded a secondary rate limit"); } },
});
// The next tick: GitHub's search no longer shows the label, so selection picks the issue up again.
out.healNextTick = await run({ cfg: healCfg, jobs: healJobs(), io: healIO, issues: { "agent:improvement": [issue("o/a", 1, "agent:improvement", "2026-11-01T00:00:00Z")] } });
// Every slot busy: still cleared, before the pass ends.
out.healBusy = await run({ ...busy, cfg: { ...healCfg, maxWorkers: 1 }, io: { ...healIO, ...lowMem.io }, jobs: [...busy.jobs, ...healJobs()], issues: healIssues() });
// Since the search, the owner put o/d#7 back to agent:ready with agent:review (a follow-up request): its agent:ready stays,
// and selection sees the fresh labels.
out.healTaskRaced = await run({
  cfg: healCfg, jobs: healJobs(), issues: healIssues(),
  io: { ...healIO, issueView: (r, n) => (r === "o/d" && n === 7 ? { state: "OPEN", labels: ["agent:ready", "agent:review", "agent:working"], title: "i7", url: "" } : null) },
});
// Since the search, the owner removed o/d#7's agent:ready (and the stale agent:working is still on): only agent:working
// comes off, and the pass doesn't launch the task from the search's agent:ready results.
out.healTaskRevoked = await run({
  cfg: healCfg, jobs: healJobs(), issues: healIssues(),
  io: { ...healIO, issueView: (r, n) => (r === "o/d" && n === 7 ? { state: "OPEN", labels: ["agent:working"], title: "i7", url: "" } : null) },
});
// o/d#7 can't be read: it's left as it is until a later tick. The stop note on o/a#6 fails to post: logged.
out.healTaskUnreadable = await run({
  cfg: healCfg, jobs: healJobs(), issues: healIssues(),
  io: { ...healIO, issueView: () => null, comment: () => { throw new Error("comment on o/a#6 failed: HTTP 403: Resource not accessible"); } },
});
// A job record that can't be read could be the running job of any issue: nothing is cleared this tick.
out.healUnreadableJob = await run({ cfg: healCfg, jobs: healJobs(), issues: healIssues(), io: healIO, rawJobFiles: { "20261208-0000-implement-a-9-torn.json": '{"id": "20261208-0000-impl' } });
// Per-label searches (a combined one came back full) saw o/a#1 differently: its decision result lacks the
// agent:needs-human its improvement result has. Each result keeps its own labels after the heal, so it isn't launched.
const seenLater = (labels: string[]) => issue("o/a", 1, ["agent:decision", "agent:improvement", "agent:working", ...labels], "2026-11-01T00:00:00Z");
out.healSnapshots = await run({
  cfg: healCfg, jobs: healJobs().slice(0, 1), io: healIO,
  state: { repos: {}, plansByDay: {}, decisionSeen: { "o/a#1": "2026-11-01T00:00:00Z" } },
  issues: { "agent:decision": [seenLater([])], "agent:improvement": [seenLater(["agent:needs-human"])] },
});
// o/a#3's job merged its PR but its agent:stacked never went on. The heal adds it, and the stack cap of 1 counts it in this
// same pass: the plan turn goes to o/b.
const stackedPr = { number: 5, url: "", state: "MERGED", headRefOid: "", baseRefName: "agent/improvements", headRefName: "agent/imp-3", mergedAt: new Date(NOW - 65 * 60_000).toISOString() };
out.healStackCap = await run({
  cfg: { ...healCfg, maxStackedPerRepo: 1, maxConcurrentPlans: 2 }, jobs: [endedJob("20261207-0000-implement-a-3-done", "o/a", 3, "done", 60)],
  issues: { "agent:improvement": [working("o/a", 3)] },
  io: {
    fetchQuota: async () => quota({ maxWorkers: 5, week: goodWeek }),
    viewIssue: () => ({ state: "OPEN", labels: ["agent:improvement", "agent:working"], comments: [] }),
    prsForHead: () => [stackedPr],
  },
});
// A dry run changes nothing.
out.healDryRun = await run({ dryRun: true, cfg: healCfg, jobs: healJobs(), issues: healIssues(), io: healIO });

// The machine was off overnight (#122): build-workflow#102's times. The real reaper, with GitHub and the worktree removal
// faked, runs every 10 min from the first tick after the boot. The workers never beat again here.
const MIN = 60_000;
const OFF = Date.parse("2026-12-06T13:30:00Z"); // the last beat
const BACK = Date.parse("2026-12-07T09:46:10Z"); // the first tick after the boot
const at = (ms: number) => new Date(ms).toISOString();
const reapedBy: string[] = [];
const realReap: Partial<TickIO> = {
  reap: (c, st, now) => reap(c, st, now, {
    editLabels: (r, n, add, remove = []) => void reapedBy.push(`labels ${r}#${n} +${add.join(",")} -${remove.join(",")}`),
    comment: (r, n, body) => void reapedBy.push(`comment ${r}#${n} ${body}`),
    removeWorkspace: (j) => void reapedBy.push(`remove ${j.id}`),
  }),
};
const beatAt = (id: string, repoSlug: string, ms: number, over: Partial<Job> = {}): Job =>
  ({ ...runningJob(id, repoSlug), createdAt: at(ms - HOUR), startedAt: at(ms - HOUR), heartbeatAt: at(ms), ...over });
const offJobs = (): Job[] => [
  beatAt("20261206-1230-implement-a-102-beat", "o/a", OFF, { issue: 102 }),
  beatAt("20261206-1230-plan-b-plan", "o/b", OFF, { mode: "plan", issue: undefined }),
  beatAt("20261206-1329-implement-c-5-lnch", "o/c", OFF, { issue: 5, status: "launched", createdAt: at(OFF - MIN), startedAt: undefined, heartbeatAt: undefined }),
];
const passed = (ms: number, over: Partial<State> = {}): State => ({ repos: {}, plansByDay: {}, lastPassAt: at(ms), ...over });
const offCfg = { maxWorkers: 3, staleMinutes: 60, launchTimeoutMinutes: 15, maxAttempts: 2, planCooldownHours: 6 };
/** One pass, with what its reaper did. */
const reapPass = async (s: Scenario) => {
  reapedBy.length = 0;
  const o = await run({ ...s, cfg: { ...offCfg, ...s.cfg }, io: { ...realReap, ...s.io } });
  return { ...o, reaped: [...reapedBy] };
};
const off: unknown[] = [await reapPass({ at: BACK, state: passed(OFF + 10_000), jobs: offJobs() })];
for (const min of [10, 20, 30, 40, 50, 60, 70]) off.push(await reapPass({ keep: true, at: BACK + min * MIN }));
out.machineOff = off as unknown;
// No active jobs: the gap is recorded without a log line.
out.machineOffIdle = await reapPass({ at: BACK, state: passed(OFF) });
out.machineOffDryRun = await reapPass({ dryRun: true, at: BACK, state: passed(OFF), jobs: offJobs() });
// One job, silent for 61 min, and what the state says about earlier passes.
const silent = () => [beatAt("20261206-1230-implement-a-102-beat", "o/a", BACK - 61 * MIN, { issue: 102 })];
const gaps: Record<string, State> = {
  "10 min": passed(BACK - 10 * MIN),
  "15 min": passed(BACK - 15 * MIN),
  "20 min": passed(BACK - 20 * MIN),
  "21 min": passed(BACK - 21 * MIN),
  "no previous pass": { repos: {}, plansByDay: {} },
  "malformed times": { repos: {}, plansByDay: {}, lastPassAt: "yesterday-ish", pumpResumedAt: "soon" },
  "times in the future": passed(BACK + HOUR, { pumpResumedAt: at(BACK + HOUR) }),
  "an older resume": passed(BACK - 10 * MIN, { pumpResumedAt: at(BACK - 70 * MIN) }),
};
const gapOut: Record<string, unknown> = {};
for (const [k, state] of Object.entries(gaps)) gapOut[k] = await reapPass({ at: BACK, state, jobs: silent() });
out.gaps = gapOut as unknown;
// 40 min of passes that end early or throw, then one that reaps: the timer ran all along, so that's no downtime.
const early: Record<string, Scenario> = {
  paused: { paused: true },
  "not configured": { io: { readWebhook: () => null } },
  "held by self-update": { io: { selfUpdateTick: async () => ({ action: "hold", decision: "holding launches" }) } },
  "updated by self-update": { io: { selfUpdateTick: async () => ({ action: "updated", from: "a".repeat(40), to: "b".repeat(40), decision: "updated" }) } },
  throwing: { paused: true, io: searchDown },
  "throwing on its config": { io: { loadConfig: boom("loadConfig") } },
};
const earlyOut: Record<string, unknown> = {};
for (const [k, s] of Object.entries(early)) {
  const passes = [await reapPass({ ...s, at: BACK - 40 * MIN, state: passed(BACK - 50 * MIN), jobs: silent() })];
  for (const min of [30, 20, 10]) passes.push(await reapPass({ ...s, keep: true, at: BACK - min * MIN }));
  earlyOut[k] = { passes, last: await reapPass({ keep: true, at: BACK }) };
}
out.earlyEnds = earlyOut as unknown;

// This machine's Claude sign-in (#125): the real probe on a fake `claude auth status`, with the real launchAll on a fake
// webhook. An improvement waits in o/a; without it (planTurn) the queue is empty, so the pass would start a plan.
const authOutput = (over: Record<string, unknown>) => JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "MARKER-email@example.test", orgName: "MARKER-org", accessToken: "MARKER-token", ...over });
const authStatus = (over: Record<string, unknown>, code = 0): Partial<TickIO> => ({ claudeLogin: (now) => readClaudeLogin(now, () => ({ code, stdout: authOutput(over), stderr: "MARKER-stderr" })) });
const endsIn = (hours: number) => at(NOW + hours * HOUR);
const launchLabels: string[] = [];
const launchOK: LaunchIO = { fetch: async () => new Response("{}", { status: 200 }), editLabels: (r, n, add) => void launchLabels.push(`${r}#${n} +${add.join(",")}`), ensureLabels: () => null };
const loginPass = async (login: Partial<TickIO>, s: Scenario = {}) => {
  launchLabels.length = 0;
  const o = await run({
    at: NOW,
    issues: { "agent:improvement": [issue("o/a", 1, "agent:improvement", "2026-11-01T00:00:00Z")] },
    ...(s.keep ? {} : { state: { repos: {}, plansByDay: { [recentDay]: 2 } } }),
    ...s,
    io: { fetchQuota: async () => quota({ week: goodWeek }), launchAll: (c, st, l, q, w, rs) => launchAll(c, st, l, q, w, rs, launchOK), ...login, ...s.io },
  });
  return { ...o, launchLabels: [...launchLabels] };
};
const garbled: Partial<TickIO> = { claudeLogin: (now) => readClaudeLogin(now, () => ({ code: 0, stdout: "MARKER-email: not JSON", stderr: "" })) };
const login: Record<string, unknown> = {
  past: await loginPass(authStatus({ loginExpiresAt: endsIn(-1) })),
  // The next passes on the same state: still ended, then unreadable.
  pastAgain: await loginPass(authStatus({ loginExpiresAt: endsIn(-1) }), { keep: true, at: NOW + 10 * MIN }),
  pastThenUnknown: await loginPass(garbled, { keep: true, at: NOW + 20 * MIN }),
};
await loginPass(authStatus({ loginExpiresAt: endsIn(-1) }));
login.renewed = await loginPass(authStatus({ loginExpiresAt: endsIn(24 * 30) }), { keep: true, at: NOW + 10 * MIN });
login.signedOut = await loginPass(authStatus({ loggedIn: false, loginExpiresAt: null }, 1));
login.soon = await loginPass(authStatus({ loginExpiresAt: endsIn(71) }));
login.later = await loginPass(authStatus({ loginExpiresAt: endsIn(73) }));
const planTurn: Scenario = { issues: {} };
login.planPast = await loginPass(authStatus({ loginExpiresAt: endsIn(-1) }), planTurn);
login.planLater = await loginPass(authStatus({ loginExpiresAt: endsIn(73) }), planTurn);
login.noDate = await loginPass(authStatus({ loginExpiresAt: null }));
login.unknown = await loginPass(garbled);
login.switchedOff = await loginPass(authStatus({ loginExpiresAt: endsIn(-1) }), { cfg: { claudeLoginHold: false } });
login.paused = await loginPass(authStatus({ loginExpiresAt: endsIn(-1) }), { paused: true });
login.dryRun = await loginPass(authStatus({ loginExpiresAt: endsIn(-1) }), { dryRun: true });
login.selfUpdateHold = await loginPass(authStatus({ loginExpiresAt: endsIn(-1) }), { io: { selfUpdateTick: async () => ({ action: "hold", decision: "holding launches to update to bbbbbbb" }) } });
// It ends 5 minutes into the pass: while the checkout work before the probe runs, or after the probe, while a local
// checkout syncs (run() puts the clock back).
const tenMinLater = () => void (Date.now = () => NOW + 10 * MIN);
const endsSoon = authStatus({ loginExpiresAt: at(NOW + 5 * MIN) });
login.endsBeforeProbe = await loginPass(endsSoon, { io: { liveCheckoutTick: async () => (tenMinLater(), "recent") } });
login.endsMidPass = await loginPass(endsSoon, { io: { syncLocalCheckout: () => (tenMinLater(), sync("in-sync")) } });
out.login = login as unknown;
out.loginNow = NOW as unknown;

// T3's schedules (#147): the real check on a scratch T3 database, over passes on one state folder.
const t3 = t3Fixture();
const schedPass = (min: number, s: Scenario = {}) =>
  run({ at: NOW + min * MIN, issues: { "agent:improvement": [issue("o/a", 1, "agent:improvement", "2026-11-01T00:00:00Z")] }, ...s, cfg: { t3Home: t3.home, ...s.cfg }, io: { fetchQuota: async () => quota({ week: goodWeek }), t3Schedules: (c) => checkT3Schedules(c), ...s.io } });
t3.set([t3.job(), t3.digest({ prompt: OLD_DIGEST_PROMPT })]);
const schedules: Record<string, unknown> = {
  outdated: await schedPass(0),
  again: await schedPass(10, { keep: true, paused: true }),
  dryRun: await schedPass(15, { keep: true, dryRun: true }),
  off: await schedPass(20, { keep: true, cfg: { t3ScheduleCheck: false } }),
  backOn: await schedPass(30, { keep: true }),
  unknown: await schedPass(40, { keep: true, cfg: { t3Home: join(t3.home, "nowhere") } }),
  throwing: await schedPass(50, { keep: true, io: { t3Schedules: () => { throw new Error("boom"); } } }),
};
await schedPass(60);
t3.set([t3.job(), t3.digest()]);
schedules.fixed = await schedPass(70, { keep: true });
out.schedules = schedules as unknown;

// T3 takes the launches but no worker claims them (#139): the real reaper and launchAll, over passes on one state folder.
// Four repos, each with an improvement waiting.
const fourImpls = { "agent:improvement": ["o/a", "o/b", "o/c", "o/d"].map((r, i) => issue(r, i + 1, "agent:improvement", `2026-11-0${i + 1}T00:00:00Z`)) };
const posted: string[] = [];
const startPass = async (min: number, s: Scenario = {}) => {
  posted.length = 0;
  const before = new Set(s.keep ? listJobs().map((j) => j.id) : (s.jobs ?? []).map((j) => j.id));
  const o = await run({
    at: NOW + min * MIN, issues: fourImpls, ...s, cfg: { ...offCfg, maxWorkers: 3, ...s.cfg },
    io: {
      ...realReap,
      allRepos: () => [...REPOS, repo("o/c", "2026-11-30T00:00:00Z"), repo("o/d", "2026-11-29T00:00:00Z")],
      fetchQuota: async () => quota({ week: goodWeek }),
      launchAll: (c, st, l, q, w, rs) => (posted.push(...l.map((x) => `${x.repo}${x.issue ? `#${x.issue}` : ""}`)), launchAll(c, st, l, q, w, rs, launchOK)),
      ...s.io,
    },
  });
  // launch() stamps createdAt with the real clock, not the pass's: put this pass's launches at its own time, in order.
  listJobs().filter((j) => !before.has(j.id)).forEach((j, i) => saveJob({ ...j, createdAt: at(NOW + min * MIN + i) }));
  return { ...o, launched: [...posted] };
};
const steps = [await startPass(0)];
// Passes every 10 min in between would read as downtime if left out, so each step sets lastPassAt itself.
const step = async (min: number) => {
  updateState((st) => void (st.lastPassAt = at(NOW + (min - 10) * MIN)));
  steps.push(await startPass(min, { keep: true }));
};
for (const min of [20, 79, 80, 90, 100, 220]) await step(min);
// The second probe's worker runs `job brief`.
const probe = listJobs().find((j) => j.status === "launched")!;
saveJob({ ...probe, status: "running", startedAt: at(NOW + 221 * MIN), heartbeatAt: at(NOW + 221 * MIN) });
await step(230);
const neverJob = (id: string, r: string, n: number | undefined, minsAgo: number): Job => ({ ...endedJob(id, r, n ?? 0, "stalled", minsAgo), issue: n, startedAt: undefined, heartbeatAt: undefined });
const twoNever = (minsAgo: number) => [neverJob("20261209-0000-implement-a-9-nev1", "o/a", 9, minsAgo + 20), neverJob("20261209-0100-implement-b-9-nev2", "o/b", 9, minsAgo)];
const modes: Record<string, unknown> = {};
for (const [mode, issues] of Object.entries<Record<string, IssueRef[]>>({
  task: { "agent:ready": [issue("o/a", 1, "agent:ready", "2026-11-01T00:00:00Z"), issue("o/b", 2, "agent:ready", "2026-11-01T00:00:00Z")] },
  implement: fourImpls,
  plan: {},
})) modes[mode] = { early: await startPass(0, { issues, jobs: twoNever(29), cfg: { maxConcurrentPlans: 3 } }), due: await startPass(0, { issues, jobs: twoNever(30), cfg: { maxConcurrentPlans: 3 } }) };
// The heal: two counted attempts on o/a#1, then a job that never started (or, to compare, one that was claimed).
const healLast = (last: Job) => startPass(0, {
  issues: { "agent:improvement": [working("o/a", 1)] },
  jobs: [endedJob("20261201-0000-implement-a-1-try1", "o/a", 1, "failed", 900), endedJob("20261201-0100-implement-a-1-try2", "o/a", 1, "failed", 800), last],
});
out.notStarting = {
  steps,
  modes,
  once: await startPass(0, { jobs: twoNever(5).slice(0, 1) }),
  dryRun: await startPass(0, { jobs: twoNever(5), dryRun: true }),
  healed: [await healLast(neverJob("20261202-0000-implement-a-1-nev", "o/a", 1, 60)), await healLast(endedJob("20261202-0000-implement-a-1-try3", "o/a", 1, "stalled", 60))],
  now: NOW,
} as unknown;

// The test takes the days from here, so its expectations don't shift if midnight passes after this process started.
out.days = { oldDay, recentDay };
console.log(JSON.stringify(out));
