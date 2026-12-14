import type { Config } from "./config";
import { releasedSince, type IssueFull } from "./decisions";
import { tickErrorText } from "./faults";
import type { PrInfo } from "./github";
import type { Job } from "./store";

/**
 * The label an ended job's issue must carry to stay out of the queue. The worker puts it on by hand before it finishes
 * (agent:needs-human before `blocked`, agent:stacked before an implement job's `done`), and nothing else stops a new
 * launch: such a job is no attempt, so maxAttempts never does. finish() checks it, and the pump's heal does when finish()
 * couldn't, both with readHandoff and applyHandoff.
 */

/** What checking and completing a hand-off talks to. Tests swap these out. */
export type HandoffIO = {
  /** The issue with its comments; null (or a throw) when it can't be read. */
  viewIssue: (repo: string, n: number) => Pick<IssueFull, "state" | "labels" | "comments"> | null;
  /** The PRs from a branch; throws when they can't be read. */
  prsForHead: (repo: string, head: string, state: "open" | "all") => PrInfo[];
  editLabels: (repo: string, n: number, add: string[], remove?: string[]) => void;
  /** Posts an issue comment, throwing when it fails. */
  comment: (repo: string, n: number, body: string) => void;
};

/** A hand-off as GitHub shows it: the issue now, the label it still needs, and the note that goes with that label. */
export type Handoff = { open: boolean; labels: string[]; add: string[]; note?: string };

/** Whether this job's end relies on a label its worker put on. A task that finished `done` doesn't: finish() clears its old agent:ready. */
export const needsHandoff = (j: Pick<Job, "issue" | "mode" | "status">): boolean =>
  !!j.issue && j.mode !== "plan" && (j.status === "blocked" || (j.status === "done" && j.mode === "implement"));

/** How both notes start, so a note already on the issue shows that this job's hand-off was completed once. */
const notePrefix = (id: string) => `🤖 Agent job \`${id}\` finished as `;

/**
 * How far back workBegan looks for earlier attempts. Well under the 30 days a `done` record is kept (src/prune.ts), so a
 * failed attempt, kept longer, is never counted after the `done` job that followed it has been pruned.
 */
const SAME_WORK_MS = 14 * 86_400_000;

/**
 * When the work that `job` ended began (ISO): the launch of the first job on its issue since the last one that finished
 * `done`, or its own. A merge from before that belongs to an earlier round of work: the owner has reopened the issue, or
 * taken agent:stacked off, since. One by an attempt that merged and then stalled is after it, also when that attempt
 * finished `done` after all once `job` was launched.
 */
export function workBegan(job: Job, jobs: Job[]): string {
  const from = Date.parse(job.createdAt) - SAME_WORK_MS;
  const earlier = jobs.filter((j) => j.repo === job.repo && j.issue === job.issue && j.createdAt < job.createdAt && Date.parse(j.createdAt) >= from);
  const lastDone = earlier.filter((j) => j.status === "done" && (j.finishedAt ?? j.createdAt) < job.createdAt).map((j) => j.createdAt).sort().at(-1) ?? "";
  return earlier.map((j) => j.createdAt).filter((at) => at > lastDone).sort()[0] ?? job.createdAt;
}

/**
 * What the issue of `job` (one needsHandoff is true for) still needs. Throws when GitHub can't be read: the caller then
 * leaves agent:working on, so the issue isn't launched before a later tick has checked it. `jobs` are all job records.
 *  - Nothing when the label is there, or when the issue is closed (a product question handed back to the planner).
 *  - `done`, and its PR was merged into the stack since the work began (workBegan): agent:stacked, whatever the owner
 *    decided meanwhile, since the work landed.
 *  - Otherwise agent:needs-human with a note, unless the issue has been released since: by an owner decision recorded
 *    while the job ran (decide() takes agent:needs-human off), or by the owner after this very note was posted.
 */
export function readHandoff(job: Job, jobs: Job[], cfg: Pick<Config, "owners" | "stackBranch">, io: Pick<HandoffIO, "viewIssue" | "prsForHead">): Handoff {
  const n = job.issue!;
  const issue = io.viewIssue(job.repo, n);
  if (!issue) throw new Error(`can't read ${job.repo}#${n}`);
  const { labels, comments } = issue;
  const open = issue.state === "OPEN";
  const none: Handoff = { open, labels, add: [] };
  if (!open || labels.includes("agent:needs-human")) return none;
  const head = `agent/imp-${n}`;
  if (job.status === "done") {
    if (labels.includes("agent:stacked")) return none;
    const began = Date.parse(workBegan(job, jobs));
    const landed = (p: PrInfo) => p.state === "MERGED" && p.baseRefName === cfg.stackBranch && Date.parse(p.mergedAt ?? "") >= began;
    if (io.prsForHead(job.repo, head, "all").some(landed)) return { ...none, add: ["agent:stacked"] };
  }
  const prefix = notePrefix(job.id);
  const noted = comments.some((c) => c.mine && c.body.startsWith(prefix));
  if (noted || releasedSince(comments, cfg.owners[0], job.startedAt ?? job.createdAt)) return none;
  const why =
    job.status === "done"
      ? `\`done\`, but this work merged no PR from \`${head}\` into \`${cfg.stackBranch}\`, so nothing was stacked`
      : "`blocked` without marking this issue as waiting for you";
  return {
    ...none,
    add: ["agent:needs-human"],
    note: `${prefix}${why}. Its summary: ${job.summary || "none"}\n\nThe pipeline has added \`agent:needs-human\`, so it doesn't start another job here. Remove the label to let it try again.`,
  };
}

/**
 * Puts the missing label on, posts its note, then takes `remove` off. The label goes first and in its own edit: gh sends
 * one edit's additions and removals as separate requests, so in a single edit agent:working could come off while the
 * label that replaces it failed. A failed edit throws with agent:working still on; a failed note is only logged.
 */
export function applyHandoff(job: Pick<Job, "repo" | "issue">, h: Handoff, remove: string[], io: Pick<HandoffIO, "editLabels" | "comment">, log: (msg: string) => void) {
  const n = job.issue!;
  if (h.add.length) io.editLabels(job.repo, n, h.add);
  if (h.note)
    try {
      io.comment(job.repo, n, h.note);
    } catch (e) {
      log(`hand-off note on ${job.repo}#${n} failed: ${tickErrorText(e)}`);
    }
  if (remove.length) io.editLabels(job.repo, n, [], remove);
}
