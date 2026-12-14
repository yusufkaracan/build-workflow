// Runs `agentctl job finish` (finish() in src/jobs.ts) against fake GitHub, decision-log, worktree and pump calls, on
// the scratch state folder in AGENT_HOME, and prints what it saw as JSON for tests/finish.test.ts. It is a separate
// process because PATHS is fixed when src/config is first imported, and bun test shares modules between test files.
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATHS, readConfig } from "../../src/config";
import { finish, type FinishIO } from "../../src/jobs";
import { ensureDirs, loadJob, loadState, saveJob, type Job, type JobStatus } from "../../src/store";

if (!process.env.AGENT_HOME?.startsWith(tmpdir())) {
  console.error("job-finish: run only with AGENT_HOME set to a scratch folder");
  process.exit(2);
}

ensureDirs();
const cfg = { ...readConfig(undefined, null, null), owners: ["o"], planCooldownHours: 6, maxAttempts: 2 };
const job = (id: string, status: Job["status"], over: Partial<Job> = {}): Job => {
  const j: Job = {
    id, mode: "implement", repo: "o/a", defaultBranch: "main", status, attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true,
    createdAt: "2026-12-01T00:00:00.000Z", notes: [], ...over,
  };
  saveJob(j);
  return j;
};

const TASK_LABELS: Record<string, string[]> = {
  "o/t#1": ["agent:working", "agent:ready"], // the hand-off was skipped: agent:ready is the old approval
  "o/t#4": ["agent:working", "agent:review"], // handed off, nothing since
  "o/t#5": ["agent:working", "agent:review", "agent:ready"], // the owner asked for a follow-up before finish ran
};
/** What GitHub shows for the o/a issues that blocked and done implement jobs end on; any other can't be read. */
const HANDOFFS: Record<number, { state?: string; labels: string[]; comments?: { author: string; body: string; createdAt: string }[]; merged?: string }> = {
  2: { labels: ["agent:improvement", "agent:stacked"] },
  14: { labels: ["agent:improvement", "agent:stacked"] },
  15: { labels: ["agent:improvement", "agent:needs-human"] },
  16: { labels: ["agent:improvement", "agent:stacked"] },
  17: { labels: ["agent:improvement", "agent:stacked"] },
  20: { labels: ["agent:improvement", "agent:working"] },
  21: { labels: ["agent:improvement", "agent:working"], merged: "agent/improvements" },
  22: { labels: ["agent:improvement", "agent:working"], merged: "main" },
  24: { labels: ["agent:improvement", "agent:working"] },
  25: { labels: ["agent:improvement", "agent:working"] },
  26: { state: "CLOSED", labels: ["agent:improvement", "agent:working"] },
  27: { labels: ["agent:improvement", "agent:working"], comments: [{ author: cfg.owners[0]!, body: "Owner decision on #30 (Which one?): A: this", createdAt: "2026-12-01T00:45:00Z" }] },
  28: { labels: ["agent:improvement", "agent:working"] },
  29: { labels: ["agent:improvement", "agent:working"] },
  31: { labels: ["agent:improvement"] }, // the owner took off the label the retry handed off with
  32: { labels: ["agent:improvement"] },
  33: { labels: ["agent:improvement"] },
};
type Call = { job: string; call: string };
const calls: Call[] = [];
let current = "";
const io: FinishIO = {
  editLabels: (repo, n, add, remove = []) => {
    calls.push({ job: current, call: `labels ${repo}#${n} +${add.join(",")} -${remove.join(",")}` });
    if (current === "edit-fails") throw new Error("label edit on o/a#24 failed: HTTP 403: rate limited");
  },
  comment: (repo, n, body) => {
    calls.push({ job: current, call: `comment ${repo}#${n} ${body}` });
    if (current === "note-fails") throw new Error("comment on o/a#28 failed: HTTP 502");
  },
  removeWorkspace: (j) => {
    calls.push({ job: current, call: `removeWorkspace ${j.id}` });
    if (j.id.startsWith("rm-fails")) throw new Error(`EACCES: permission denied, rmdir '${PATHS.worktrees}/${j.id}/node_modules'`);
  },
  kick: () => void calls.push({ job: current, call: "kick" }),
  settleDecisions: (repo, handled, by, briefedAt) => {
    briefs[current] = briefedAt ?? null;
    calls.push({ job: current, call: `settleDecisions ${repo} [${handled.join(",")}] ${by}` });
    return { handled, left: [9] };
  },
  reconcileVision: (repo) => {
    calls.push({ job: current, call: `reconcileVision ${repo}` });
    if (current === "vision-unreadable") throw new Error("gh issue list failed (1): HTTP 502: Bad Gateway");
  },
  // The labels on each o/t task issue when its job finishes; any other issue can't be read.
  issueView: (repo, n) => {
    calls.push({ job: current, call: `view ${repo}#${n}` });
    if (n === 7) throw new Error("Unexpected token < in JSON");
    const labels = TASK_LABELS[`${repo}#${n}`];
    return labels ? { state: "OPEN", labels, title: "t", url: "" } : null;
  },
  viewIssue: (repo, n) => {
    calls.push({ job: current, call: `read ${repo}#${n}` });
    const h = HANDOFFS[n];
    if (repo === "o/t" && n === 2) return { state: "OPEN", labels: ["agent:ready", "agent:needs-human"], comments: [] };
    return h && repo === "o/a" ? { state: h.state ?? "OPEN", labels: h.labels, comments: h.comments ?? [] } : null;
  },
  prsForHead: (repo, head, state) => {
    calls.push({ job: current, call: `prs ${repo} ${head} ${state}` });
    if (current === "prs-unreadable") throw new Error("gh pr list failed (1): HTTP 502");
    const base = HANDOFFS[Number(head.split("-")[1])]?.merged;
    return base ? [{ number: 50, url: "", state: "MERGED", headRefOid: "", baseRefName: base, headRefName: head, mergedAt: "2026-12-01T01:00:00Z" }] : [];
  },
};

const out: Record<string, unknown> = {};
const briefs: Record<string, string | null> = {};
function run(id: string, status: JobStatus, summary: string, filed: number[] = [], handled: number[] = []) {
  current = id;
  const before = Date.now();
  const text = finish(id, status, summary, cfg, filed, handled, io);
  const j = loadJob(id)!;
  out[id] = {
    text, before, after: Date.now(),
    job: { status: j.status, summary: j.summary ?? null, filedIssue: j.filedIssue ?? null, filedIssues: j.filedIssues ?? null, finishedAt: j.finishedAt ?? null },
    calls: calls.filter((c) => c.job === id).map((c) => c.call),
    briefedAt: briefs[id] ?? null,
  };
}

// Already finished: nothing changes.
for (const s of ["done", "failed", "blocked"] as const) {
  job(`already-${s}`, s, { issue: 1, summary: `was ${s}`, finishedAt: "2026-12-01T01:00:00.000Z" });
  run(`already-${s}`, "done", "again");
}
// The pump marked it stalled before the worker finished.
job("was-stalled", "stalled", { issue: 2, summary: "no heartbeat for 60 min" });
run("was-stalled", "done", "late but done");
// Plan jobs, one repo each, so each repo state shows only its own job.
job("plan-done", "running", { mode: "plan", repo: "o/p1", startedAt: "2026-12-01T00:30:00.000Z" });
run("plan-done", "done", "filed three", [12, 15, 13], [3, 4]);
job("plan-blocked", "running", { mode: "plan", repo: "o/p2" });
run("plan-blocked", "blocked", "filed one", [20], [5]);
job("plan-failed", "running", { mode: "plan", repo: "o/p3" });
run("plan-failed", "failed", "broke", [], [6]);
// Implement jobs.
job("impl-failed-1", "running", { issue: 11 });
run("impl-failed-1", "failed", "tests broke");
job("prior-stall-12", "stalled", { issue: 12, startedAt: "2026-12-01T00:30:00.000Z" });
job("impl-failed-12", "running", { issue: 12 });
run("impl-failed-12", "failed", "tests broke again");
job("prior-refused-13", "failed", { issue: 13, launchFailed: true });
job("impl-failed-13", "running", { issue: 13 });
run("impl-failed-13", "failed", "tests broke");
job("impl-done", "running", { issue: 14 });
run("impl-done", "done", "stacked");
job("impl-blocked", "running", { issue: 15 });
run("impl-blocked", "blocked", "needs the owner");
// The worker's hand-off label never went on (#141).
const START = { startedAt: "2026-12-01T00:30:00.000Z" };
for (const [id, issue, status] of [
  ["unmarked-blocked", 20, "blocked"], ["unmarked-stacked", 21, "done"], ["unmarked-done", 22, "done"], ["unreadable", 23, "blocked"],
  ["edit-fails", 24, "blocked"], ["prs-unreadable", 25, "done"], ["closed", 26, "blocked"], ["decided", 27, "blocked"], ["note-fails", 28, "blocked"],
] as const) {
  job(id, "running", { issue, ...START });
  run(id, status, "what it said");
}
// Finishing late, after the pump marked it stalled and launched a retry: the hand-off is the retry's.
const LATER = { createdAt: "2026-12-01T02:00:00.000Z" };
for (const [retry, issue] of [["running", 29], ["blocked", 31], ["done", 32], ["failed", 33]] as const) {
  job(`retry-${issue}`, retry, { issue, ...LATER, ...(retry === "failed" ? { launchFailed: true } : {}) });
  job(`late-${retry}`, "stalled", { issue, ...START });
  run(`late-${retry}`, "blocked", "too late");
}
// A task job.
job("task-done", "running", { mode: "task", repo: "o/t", issue: 1 });
run("task-done", "done", "did the task");
job("task-handed-off", "running", { mode: "task", repo: "o/t", issue: 4 });
run("task-handed-off", "done", "PR #9");
job("task-follow-up-asked", "running", { mode: "task", repo: "o/t", issue: 5 });
run("task-follow-up-asked", "done", "PR #10");
job("task-unreadable", "running", { mode: "task", repo: "o/t", issue: 6 });
run("task-unreadable", "done", "PR #11");
job("task-view-throws", "running", { mode: "task", repo: "o/t", issue: 7 });
run("task-view-throws", "done", "PR #12");
job("task-blocked", "running", { mode: "task", repo: "o/t", issue: 2 });
run("task-blocked", "blocked", "needs the owner");
job("task-failed", "running", { mode: "task", repo: "o/t", issue: 3 });
run("task-failed", "failed", "broke");
// Its worktree can't be deleted (root-owned files): the rest of finishing still happens.
job("rm-fails", "running", { issue: 16 });
run("rm-fails", "done", "stacked anyway");
job("rm-fails-plan", "running", { mode: "plan", repo: "o/p4" });
run("rm-fails-plan", "blocked", "filed one", [30]);
// The vision issue can't be read when the job finishes.
job("vision-unreadable", "running", { issue: 17 });
run("vision-unreadable", "done", "stacked");

out.repos = loadState().repos;
out.log = existsSync(join(PATHS.logs, "pump.log")) ? readFileSync(join(PATHS.logs, "pump.log"), "utf8") : "";
console.log(JSON.stringify(out));
