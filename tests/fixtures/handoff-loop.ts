// Runs whole rounds of the pipeline on one issue (#141): the pump's tick pass with its heal and selection, a launch, and
// the worker's finish(), all over one fake GitHub that keeps the issue's labels and comments between rounds. Prints what
// each scenario did as JSON for tests/handoff.test.ts. A separate process, as tick-pass.ts, on the scratch AGENT_HOME.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PATHS, readConfig, type Config } from "../../src/config";
import type { IssueFull } from "../../src/decisions";
import type { IssueRef } from "../../src/github";
import type { HandoffIO } from "../../src/handoff";
import { finish, type FinishIO } from "../../src/jobs";
import { tickOnce, type TickIO } from "../../src/pump";
import type { SelfUpdateIO } from "../../src/selfupdate";
import { ensureDirs, listJobs, saveJob, type JobMode, type JobStatus, type RepoInfo } from "../../src/store";

const home = process.env.AGENT_HOME ? resolve(process.env.AGENT_HOME) : "";
if (!home.startsWith(join(tmpdir(), "/")) || (existsSync(home) && readdirSync(home).length)) {
  console.error("handoff-loop: run only with AGENT_HOME set to a new, empty scratch folder");
  process.exit(2);
}
ensureDirs();

const cfg: Config = { ...readConfig(undefined, null, null), owners: ["o"], grindDir: "/x", includeSelf: true, selfUpdate: false, maxWorkers: 3, minFreeMemMb: 1500, memPerWorkerMb: 500, maxAttempts: 2 };
const REPO: RepoInfo = { slug: "o/a", localPath: "/x/o/a", defaultBranch: "main", hasWorkflows: false, pushedAt: "2026-12-02T00:00:00Z", eligible: true };
const CREATED = "2026-11-01T00:00:00Z";
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

type GitHub = { state: string; labels: string[]; comments: IssueFull["comments"]; mergedAt?: string; down: boolean; failEdits: boolean; failRemovals: boolean; searchLabels?: string[] };
type Round = { round: number; launched: string[]; labels: string[]; comments: number };
type Scenario = {
  mode: JobMode;
  status: JobStatus;
  github?: Partial<GitHub>;
  /** What happens on GitHub while the job of this round runs, before it finishes. */
  working?: (gh: GitHub, round: number) => void;
  /** What happens between that finish and the next tick, 30 minutes later. */
  after?: (gh: GitHub, round: number) => void;
};

async function play(s: Scenario) {
  for (const f of [PATHS.state, PATHS.status]) rmSync(f, { force: true });
  for (const f of readdirSync(PATHS.jobs)) rmSync(join(PATHS.jobs, f), { force: true });
  const queue = s.mode === "task" ? "agent:ready" : "agent:improvement";
  const gh: GitHub = { state: "OPEN", labels: [queue], comments: [], down: false, failEdits: false, failRemovals: false, ...s.github };
  const handoffIO: HandoffIO = {
    viewIssue: () => (gh.down ? null : { state: gh.state, labels: [...gh.labels], comments: [...gh.comments] }),
    prsForHead: (_r, head) => (gh.mergedAt ? [{ number: 5, url: "", state: "MERGED", headRefOid: "", baseRefName: cfg.stackBranch, headRefName: head, mergedAt: gh.mergedAt }] : []),
    editLabels: (_r, _n, add, remove = []) => {
      if (gh.down || gh.failEdits || (gh.failRemovals && remove.length)) throw new Error("label edit on o/a#1 failed: HTTP 502");
      gh.labels = [...gh.labels.filter((l) => !remove.includes(l)), ...add.filter((l) => !gh.labels.includes(l))];
    },
    comment: (_r, _n, body) => void gh.comments.push({ author: "o", body, createdAt: iso(), mine: true }),
  };
  const finishIO: FinishIO = {
    ...handoffIO, removeWorkspace: () => {}, kick: () => {}, settleDecisions: () => ({ handled: [], left: [] }), reconcileVision: () => {},
    issueView: () => null,
  };
  let launched: string[] = [];
  const tickIO: TickIO = {
    ...handoffIO,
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
    allRepos: () => [REPO],
    fetchQuota: async () => ({ state: "normal", maxWorkers: 3, teamAllowed: false, codexReview: true, detail: "test reading" }),
    memAvailableMb: () => 8000,
    searchOpenIssuesByLabels: (_scopes, labels) => {
      const seen = gh.searchLabels ?? gh.labels;
      const ref = (): IssueRef => ({ repo: "o/a", number: 1, title: "i1", labels: [...seen], createdAt: CREATED, updatedAt: CREATED, url: "" });
      return new Map(labels.map((l) => [l, (gh.state === "OPEN" || gh.searchLabels) && seen.includes(l) ? [ref()] : []]));
    },
    issueView: () => null,
    syncLocalCheckout: () => ({ status: "in-sync", detail: "", ahead: 0, behind: 0, blocking: false }),
    pendingCounts: () => ({}),
    urgentPending: () => new Set<string>(),
    launchAll: async (_c, _s, launches) => {
      for (const l of launches) {
        launched.push(`${l.mode} ${l.repo}#${l.issue}`);
        gh.labels.push("agent:working");
        saveJob({
          id: `20261214-0000-${l.mode}-a-1-try${listJobs().length + 1}`, mode: l.mode, repo: l.repo, issue: l.issue, defaultBranch: "main", status: "running", attempt: 1, quotaState: "normal",
          teamAllowed: false, codexReview: true, createdAt: iso(), startedAt: iso(), heartbeatAt: iso(), notes: [],
        });
      }
      return { launched: launches.length, held: -1 };
    },
  };
  const rounds: Round[] = [];
  for (let round = 1; round <= 5; round++) {
    launched = [];
    await tickOnce(false, tickIO);
    for (const j of listJobs().filter((j) => j.status === "running")) {
      s.working?.(gh, round);
      finish(j.id, s.status, `round ${round}`, cfg, [], [], finishIO);
    }
    s.after?.(gh, round);
    rounds.push({ round, launched, labels: [...gh.labels].sort(), comments: gh.comments.length });
    // 30 minutes pass: past the heal's grace and selection's window for recently handled issues.
    const earlier = (t: string) => new Date(Date.parse(t) - 30 * 60_000).toISOString();
    for (const j of listJobs()) saveJob({ ...j, createdAt: earlier(j.createdAt), startedAt: earlier(j.startedAt!), heartbeatAt: earlier(j.heartbeatAt!), finishedAt: earlier(j.finishedAt!) });
    for (const c of gh.comments) c.createdAt = earlier(c.createdAt);
    if (gh.mergedAt) gh.mergedAt = earlier(gh.mergedAt);
  }
  return { launches: rounds.flatMap((r) => r.launched), rounds, labels: [...gh.labels].sort(), comments: gh.comments.map((c) => c.body) };
}

const breaksIn1 = (key: "down" | "failEdits" | "failRemovals"): Pick<Scenario, "working" | "after"> => ({
  working: (gh, r) => void (gh[key] = r === 1),
  after: (gh, r) => void (r === 2 && (gh[key] = false)),
});
const merges = (gh: GitHub) => void (gh.mergedAt = iso());
const decided = (gh: GitHub) => void gh.comments.push({ author: "o", body: "Owner decision on #9 (Which?): A: this one", createdAt: iso() });
const out: Record<string, unknown> = {
  blocked: await play({ mode: "implement", status: "blocked" }),
  blockedTask: await play({ mode: "task", status: "blocked" }),
  doneNotStacked: await play({ mode: "implement", status: "done" }),
  doneStacked: await play({ mode: "implement", status: "done", working: merges }),
  // GitHub is down, or refuses edits, from the first finish until after the second tick: the third tick's heal does it.
  blockedDown: await play({ mode: "implement", status: "blocked", ...breaksIn1("down") }),
  blockedEditFails: await play({ mode: "implement", status: "blocked", ...breaksIn1("failEdits") }),
  doneStackedDown: await play({ mode: "implement", status: "done", ...breaksIn1("down"), working: (gh, r) => (merges(gh), void (gh.down = r === 1)) }),
  // The owner reopened a landed issue (or took agent:stacked off): the next job ends done without merging anything.
  reopened: await play({
    mode: "implement", status: "done",
    working: (gh, r) => void (r === 1 && merges(gh)),
    after: (gh, r) => void (r === 1 && (gh.labels = gh.labels.filter((l) => l !== "agent:stacked"))),
  }),
  doneNotStackedDown: await play({ mode: "implement", status: "done", ...breaksIn1("down") }),
  // The label went on but agent:working didn't come off, and the owner removed the label before the heal.
  releasedBeforeHeal: await play({
    mode: "implement", status: "blocked",
    working: (gh, r) => void (gh.failRemovals = r === 1),
    after: (gh, r) => {
      gh.failRemovals = false;
      if (r === 1) gh.labels = gh.labels.filter((l) => l !== "agent:needs-human");
    },
  }),
  // The owner's retry: agent:needs-human removed after the first blocked job.
  retried: await play({ mode: "implement", status: "blocked", after: (gh, r) => void (r === 2 && (gh.labels = gh.labels.filter((l) => l !== "agent:needs-human"))) }),
  // The same, while GitHub's search still shows the agent:working that came off.
  retriedStaleSearch: await play({
    mode: "implement", status: "blocked",
    after: (gh, r) => {
      if (r === 1) gh.labels = ["agent:improvement"];
      gh.searchLabels = r === 1 ? ["agent:improvement", "agent:working"] : undefined;
    },
  }),
  // An owner decision released the issue while the first job was ending.
  decided: await play({ mode: "implement", status: "blocked", working: (gh, r) => void (r === 1 && decided(gh)) }),
  decidedDown: await play({
    mode: "implement", status: "blocked",
    working: (gh, r) => {
      gh.down = r === 1;
      if (r === 1) decided(gh);
    },
    after: (gh) => void (gh.down = false),
  }),
  // A product question handed back: the worker closed the issue.
  closed: await play({ mode: "implement", status: "blocked", working: (gh) => void (gh.state = "CLOSED") }),
  // The same with GitHub down at the finish, and a search that still shows the issue as open.
  closedDown: await play({
    mode: "implement", status: "blocked",
    working: (gh) => void Object.assign(gh, { state: "CLOSED", down: true }),
    after: (gh, r) => void Object.assign(gh, { down: false, searchLabels: r === 1 ? ["agent:improvement", "agent:working"] : undefined }),
  }),
};
console.log(JSON.stringify(out));
