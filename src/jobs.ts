import { readFileSync, writeFileSync } from "node:fs";
import { hostname, totalmem } from "node:os";
import { join } from "node:path";
import { PATHS, type Config } from "./config";
import { describePending, reconcileVision, settleDecisions, viewIssue } from "./decisions";
import { commentChecked, editLabels, issueView, prsForHead } from "./github";
import { applyHandoff, needsHandoff, readHandoff, type HandoffIO } from "./handoff";
import { log, run } from "./sh";
import { ACTIVE, failedAttempts, listJobs, loadJob, repoState, updateJob, updateState, type Job, type JobStatus } from "./store";
import { currentT3Worktree } from "./t3worktrees";
import { removeWorkspace } from "./workspace";

export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => vars[k] ?? m);
}

/** Sidebar name for the worker's T3 thread, e.g. "🤖 implement · fund-returns#2: unit-test the fetch script". */
export function threadTitle(job: Job): string {
  const name = job.repo.split("/")[1] ?? job.repo;
  const what = job.mode === "plan" ? "improvement turn" : (job.title ?? "").trim();
  const full = `🤖 ${job.mode} · ${name}${job.issue ? `#${job.issue}` : ""}${what ? `: ${what}` : ""}`;
  return full.length > 90 ? `${full.slice(0, 89).trimEnd()}…` : full;
}

export function jobVars(job: Job, cfg: Config): Record<string, string> {
  return {
    JOB_ID: job.id,
    MODE: job.mode,
    REPO: job.repo,
    ISSUE: job.issue ? String(job.issue) : "",
    ISSUE_REF: job.issue ? `${job.repo}#${job.issue}` : "none (this job files one)",
    DEFAULT_BRANCH: job.defaultBranch,
    STACK_BRANCH: cfg.stackBranch,
    QUOTA_STATE: job.quotaState,
    TEAM_ALLOWED: String(job.teamAllowed),
    CODEX_REVIEW: String(job.codexReview),
    OWNER: cfg.owners[0],
    GRIND_DIR: cfg.grindDir,
    ATTEMPT: String(job.attempt),
    MAX_ATTEMPTS: String(cfg.maxAttempts),
    MACHINE: hostname(),
    RAM_GB: (totalmem() / 1024 ** 3).toFixed(1),
    MIN_FREE_MB: String(cfg.minFreeMemMb),
    THREAD_TITLE: threadTitle(job),
    REPO_NAME: job.repo.split("/")[1] ?? job.repo,
    PENDING_DECISIONS: job.mode === "plan" ? describePending(job.repo) : "none",
  };
}

const stop = (msg: string) => ({ ok: false, text: `${msg}\nStop now and end your turn without doing anything else.` });

/** What `brief` reads outside the job record. Tests swap it out. */
export type BriefIO = {
  /** The T3 worktree the worker runs in (src/t3worktrees.ts linkedT3Worktree), or null. May throw: recording is best-effort. */
  t3Worktree: (cfg: Config) => string | null;
};
const realBriefIO: BriefIO = { t3Worktree: (cfg) => currentT3Worktree(cfg) };

/**
 * First thing every worker runs: claims the job and prints its full instructions. Records the T3 worktree the worker
 * runs in as job.t3Worktree when there is one, so the T3 worktree prune can link the thread to the job; a failure
 * there is ignored and changes neither the output nor the exit.
 */
export function brief(id: string, cfg: Config, io: BriefIO = realBriefIO): { ok: boolean; text: string } {
  let job: Job | null;
  try {
    job = loadJob(id);
  } catch {
    return stop("UNKNOWN JOB: that is not a valid job id.");
  }
  if (!job) return stop(`UNKNOWN JOB ${id}.`);
  if (job.status !== "launched") return stop(`JOB ${id} IS ALREADY ${job.status.toUpperCase()}: this is a duplicate run.`);
  let t3Worktree: string | null = null;
  try {
    t3Worktree = io.t3Worktree(cfg);
  } catch (e) {
    log(`brief ${id}: couldn't tell its T3 worktree: ${(e as Error).message}`);
  }
  // Claim it on the fresh record: a second run of the same webhook, or the reaper, may have got there meanwhile.
  let claimed = false as boolean; // set inside the callback, which TS doesn't follow
  const fresh = updateJob(id, (j) => {
    claimed = false;
    if (j.status !== "launched") return false;
    const now = new Date().toISOString();
    Object.assign(j, { status: "running", startedAt: now, heartbeatAt: now }, typeof t3Worktree === "string" && t3Worktree ? { t3Worktree } : {});
    claimed = true;
  });
  if (!fresh) return stop(`UNKNOWN JOB ${id}.`);
  if (!claimed) return stop(`JOB ${id} IS ALREADY ${fresh.status.toUpperCase()}: this is a duplicate run.`);
  job = fresh;
  const vars = jobVars(job, cfg);
  const read = (f: string) => readFileSync(join(PATHS.playbooks, f), "utf8");
  return { ok: true, text: render(`${read("RUNBOOK.md")}\n\n---\n\n${read(`${job.mode}.md`)}`, vars) };
}

export function beat(id: string, note?: string, quiet = false): { ok: boolean; text: string } {
  // Under the job's lock, so a beat that read `running` can't write it back over a finish or a stall that landed meanwhile.
  const job = updateJob(id, (j) => {
    if (j.status !== "running") return false;
    j.heartbeatAt = new Date().toISOString();
    if (note && !quiet) j.notes = [...(j.notes ?? []), `${j.heartbeatAt} ${note}`].slice(-40);
  });
  if (!job) return { ok: false, text: `STOP: unknown job ${id}` };
  if (job.status !== "running") return { ok: false, text: `STOP: job ${id} is ${job.status}. Stop working and end your turn.` };
  return { ok: true, text: "ok" };
}

export function kick() {
  writeFileSync(PATHS.kick, new Date().toISOString());
  run(["systemctl", "--user", "start", "--no-block", "agent-pump.service"]);
}

/** What finishing a job talks to outside its own state: GitHub, the decision log, its worktrees and the pump. Tests swap these out. */
export type FinishIO = {
  editLabels: typeof editLabels;
  comment: HandoffIO["comment"];
  removeWorkspace: typeof removeWorkspace;
  kick: typeof kick;
  settleDecisions: typeof settleDecisions;
  reconcileVision: typeof reconcileVision;
  issueView: typeof issueView;
  viewIssue: HandoffIO["viewIssue"];
  prsForHead: HandoffIO["prsForHead"];
};
const realFinishIO: FinishIO = {
  editLabels, comment: (repo, n, body) => commentChecked(repo, n, body), removeWorkspace, kick, settleDecisions, reconcileVision, issueView, viewIssue, prsForHead,
};

/**
 * A job the pump marked stalled can finish late, when a retry is already at work on its issue or has finished it: the
 * labels are then the retry's, agent:working included (left on for the heal if the retry couldn't check its hand-off),
 * and one the owner took off since stays off. A retry that failed or stalled handed nothing off, so it doesn't count.
 */
const takenOver = (job: Job) =>
  listJobs().some((j) => j.repo === job.repo && j.issue === job.issue && j.createdAt > job.createdAt && [...ACTIVE, "done", "blocked"].includes(j.status));

export function finish(id: string, status: JobStatus, summary: string, cfg: Config, filed: number[] = [], handled: number[] = [], io: FinishIO = realFinishIO): string {
  // Decide on the fresh record under the job's lock: a beat, the reaper or another finish may have written it meanwhile.
  // Everything after (GitHub, decisions, the workspace) runs only when this call made the transition.
  // Set inside the callback, which TS doesn't follow: the casts keep them from narrowing to false.
  let wasStalled = false as boolean;
  let finishedHere = false as boolean;
  const job = updateJob(id, (j) => {
    finishedHere = false;
    if (["done", "failed", "blocked"].includes(j.status)) return false;
    wasStalled = j.status === "stalled";
    Object.assign(j, { status, summary, finishedAt: new Date().toISOString(), filedIssue: filed[0], filedIssues: filed.length > 1 ? filed : undefined });
    finishedHere = true;
  });
  if (!job) throw new Error(`unknown job ${id}`);
  if (!finishedHere) return `job ${id} was already finished (${job.status})`;

  if (job.mode === "plan")
    updateState((state) => {
      const rs = repoState(state, job.repo);
      if (filed.length) rs.lastPlanIssue = Math.max(...filed);
      if (status !== "done") rs.cooldownUntil = new Date(Date.now() + cfg.planCooldownHours * 3_600_000).toISOString();
    });
  let settled = "";
  if (job.mode === "plan" && status !== "failed") {
    const s = io.settleDecisions(job.repo, handled, job.id, job.startedAt);
    if (s.handled.length || s.left.length)
      settled = ` · decisions acted on: ${s.handled.map((n) => `#${n}`).join(", ") || "none"}${s.left.length ? `; still pending: ${s.left.map((n) => `#${n}`).join(", ")}` : ""}`;
  }

  if (job.issue) {
    try {
      if (status === "failed") {
        const fails = failedAttempts(listJobs(), job.repo, job.issue);
        if (fails >= cfg.maxAttempts) {
          io.editLabels(job.repo, job.issue, ["agent:needs-human"], ["agent:working"]);
          io.comment(job.repo, job.issue, `🤖 Agent job \`${job.id}\` failed: ${summary}\n\nThat was attempt ${fails} of ${cfg.maxAttempts}, so the pipeline has stopped retrying. Remove \`agent:needs-human\` to let it try again.`);
        } else io.editLabels(job.repo, job.issue, [], ["agent:working"]);
      } else if (status === "done" && job.mode === "task") {
        // A task hands off with agent:review only, so the owner asks for a follow-up by adding agent:ready again.
        // The playbook's hand-off already dropped agent:ready, so with agent:review on the issue an agent:ready is the
        // owner's new request and stays. Without agent:review the hand-off was skipped, so agent:ready is the old
        // approval: clear it, so the finished task doesn't relaunch. If the issue can't be read, keep agent:ready: a
        // relaunch finds the open PR (playbook step 1), while an erased request would be lost without a trace.
        // blocked keeps agent:ready: the owner retries it by removing agent:needs-human.
        let labels: string[] | undefined;
        try {
          labels = io.issueView(job.repo, job.issue)?.labels;
        } catch (e) {
          log(`finish ${id}: couldn't read ${job.repo}#${job.issue}: ${(e as Error).message}`);
        }
        const staleReady = !!labels && !labels.includes("agent:review");
        io.editLabels(job.repo, job.issue, [], staleReady ? ["agent:working", "agent:ready"] : ["agent:working"]);
      } else if (needsHandoff(job)) {
        // blocked, or an implement job's done: nothing but the worker's label keeps the issue from launching again, so
        // check it's there. If GitHub can't be read or the edit fails, agent:working stays on and the pump's heal
        // applies the same rule (src/pump.ts healWorking).
        if (takenOver(job)) log(`finish ${id}: left the labels of ${job.repo}#${job.issue} to the job launched after it`);
        else {
          const h = readHandoff(job, listJobs(), cfg, io);
          applyHandoff(job, h, ["agent:working"], io, (m) => log(`finish ${id}: ${m}`));
          if (h.add.length) log(`finish ${id}: added the missing ${h.add.join(", ")} to ${job.repo}#${job.issue}`);
        }
      } else io.editLabels(job.repo, job.issue, [], ["agent:working"]);
    } catch (e) {
      log(`finish ${id}: label cleanup failed: ${(e as Error).message}`);
    }
  }
  if (job.mode !== "task") {
    // Plan and implement jobs rewrite the vision issue; put back any decision recorded meanwhile.
    try {
      io.reconcileVision(job.repo);
    } catch (e) {
      log(`finish ${id}: vision reconcile failed: ${(e as Error).message}`);
    }
  }
  try {
    io.removeWorkspace(job);
  } catch (e) {
    // The pump's sweep retries it every tick, and reports it if it stays stuck.
    log(`finish ${id}: workspace removal failed: ${(e as Error).message}`);
  }
  log(`finished ${id}: ${status} — ${summary}`);
  io.kick();
  return `job ${id} finished as ${status}${settled}${wasStalled ? " (note: the pump had already marked it stalled; its issue may have been retried)" : ""}`;
}

export function describe(job: Job): string {
  const age = (iso?: string) => (iso ? `${Math.round((Date.now() - Date.parse(iso)) / 60_000)}m` : "-");
  const issue = job.issue ? `#${job.issue}` : "";
  return `${job.id}  ${job.status.padEnd(8)} ${job.mode.padEnd(9)} ${job.repo}${issue}  age ${age(job.createdAt)} beat ${age(job.heartbeatAt)}${job.summary ? `  — ${job.summary}` : ""}`;
}

export const activeJobs = () => listJobs().filter((j) => ACTIVE.includes(j.status));
