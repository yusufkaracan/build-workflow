import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PATHS, type Config } from "./config";
import { run, runOk } from "./sh";
import { assertNotSelf, type SelfScope } from "./repos";
import { ACTIVE, JOB_ID_RE, loadJob, updateJob, type Job, type StuckWorktree } from "./store";

/** Agents work in their own clones, never in the owner's checkouts under grindDir. */
export function clonePath(slug: string): string {
  const [owner, name] = slug.split("/");
  return join(PATHS.repos, owner, name);
}

/** How long one git fetch or push may take. `run` blocks the process, so without a limit a dead connection would freeze it. */
export const REMOTE_GIT_TIMEOUT_MS = 10 * 60_000;

export function ensureClone(slug: string, cfg: SelfScope): string {
  assertNotSelf(cfg, slug);
  const dir = clonePath(slug);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dirname(dir), { recursive: true });
    runOk(["gh", "repo", "clone", slug, dir, "--", "--filter=blob:none", "--quiet"], { timeoutMs: 20 * 60_000 });
  } else {
    runOk(["git", "-C", dir, "fetch", "origin", "--prune", "--quiet"], { timeoutMs: REMOTE_GIT_TIMEOUT_MS });
  }
  pinGhToOrigin(dir);
  run(["git", "-C", dir, "worktree", "prune"]);
  pruneMergedBranches(dir);
  return dir;
}

/**
 * `gh repo clone` of a fork adds the parent as `upstream` and makes it gh's default repo, so a plain
 * `gh issue list` or `gh pr create` in the clone would hit the parent instead of the repo the job is for.
 * Make origin the default (local git config, no network), for new clones and ones made before this existed.
 */
export function pinGhToOrigin(clone: string) {
  // Pin origin first, so a failure part-way never leaves the clone with no default at all. --replace-all also
  // collapses a key that holds several values; a plain set refuses those.
  runOk(["git", "-C", clone, "config", "--local", "--replace-all", "remote.origin.gh-resolved", "base"]);
  // --get-regexp prints a key once per value, so dedupe: a second --unset-all of the same key would fail.
  const keys = run(["git", "-C", clone, "config", "--local", "--name-only", "--get-regexp", "^remote\\..*\\.gh-resolved$"]).stdout;
  for (const key of new Set(keys.split("\n").filter(Boolean))) {
    if (key !== "remote.origin.gh-resolved") runOk(["git", "-C", clone, "config", "--local", "--unset-all", key]);
  }
}

const localBranches = (clone: string, pattern: string) =>
  run(["git", "-C", clone, "for-each-ref", "--format=%(refname:short)%09%(upstream:track)%09%(worktreepath)", pattern]).stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name, track, worktree] = l.split("\t");
      return { name, gone: track === "[gone]", worktree };
    });

/** Delete a local branch of the clone, detaching the worktree that has it checked out (its files stay as they are). */
export function deleteLocalBranch(clone: string, branch: string): boolean {
  const b = localBranches(clone, `refs/heads/${branch}`).find((x) => x.name === branch);
  if (!b) return false;
  if (b.worktree) run(["git", "-C", b.worktree, "checkout", "--quiet", "--detach"]);
  return run(["git", "-C", clone, "branch", "-D", branch]).code === 0;
}

/**
 * Sweep up local agent/imp-* branches whose PR was merged into the stack but which `agentctl stack merge`
 * didn't delete (older merges, or a merge done by hand). Merging deletes the branch on origin, so its
 * upstream shows as gone. Branches still on origin, and any checked out in a worktree, are kept.
 */
export function pruneMergedBranches(clone: string): string[] {
  const gone = localBranches(clone, "refs/heads/agent/imp-*").filter((b) => b.gone && !b.worktree);
  return gone.map((b) => b.name).filter((name) => run(["git", "-C", clone, "branch", "-D", name]).code === 0);
}

export function remoteHas(clone: string, branch: string): boolean {
  return run(["git", "-C", clone, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]).code === 0;
}

export function branchFor(job: Job): string | null {
  if (job.mode === "task") return `agent/task-${job.issue}`;
  if (job.mode === "implement") return `agent/imp-${job.issue}`;
  return null;
}

export function prepareWorkspace(job: Job, cfg: Config): NonNullable<Job["workspace"]> {
  if (job.workspace && existsSync(job.workspace.path)) return job.workspace;
  const clone = ensureClone(job.repo, cfg);
  const path = join(PATHS.worktrees, job.id);
  let ws: NonNullable<Job["workspace"]>;
  if (job.mode === "plan") {
    // Plan against what the repo will look like once the stack lands.
    const base = remoteHas(clone, cfg.stackBranch) ? `origin/${cfg.stackBranch}` : `origin/${job.defaultBranch}`;
    runOk(["git", "-C", clone, "worktree", "add", "--detach", path, base]);
    ws = { path, branch: null, base };
  } else {
    if (!job.issue) throw new Error(`${job.mode} job has no issue`);
    const parent = job.mode === "task" ? job.defaultBranch : cfg.stackBranch;
    if (!remoteHas(clone, parent)) throw new Error(`origin/${parent} does not exist${job.mode === "implement" ? " (run `agentctl stack prepare` first)" : ""}`);
    const branch = branchFor(job)!;
    // A previous attempt may have pushed this branch (and opened a PR): continue from it.
    const start = remoteHas(clone, branch) ? `origin/${branch}` : `origin/${parent}`;
    runOk(["git", "-C", clone, "worktree", "add", "-B", branch, path, start]);
    ws = { path, branch, base: `origin/${parent}` };
  }
  recordWorkspace(job.id, ws, () => removeWorktreePath(job.repo, path));
  job.workspace = ws;
  return ws;
}

/**
 * Record a new workspace on the job's fresh record (only that field: the caller's copy was loaded before the clone
 * and worktree work). If the job is no longer active, because the reaper stalled it or its record was pruned
 * meanwhile, remove the new worktree with `remove` and throw: the sweep would delete it anyway, or never find it.
 */
export function recordWorkspace(id: string, ws: NonNullable<Job["workspace"]>, remove: () => void) {
  const fresh = updateJob(id, (j) => (ACTIVE.includes(j.status) ? void (j.workspace = ws) : false));
  if (fresh && ACTIVE.includes(fresh.status)) return;
  remove();
  throw new Error(`STOP: job ${id} is ${fresh?.status ?? "gone"}, so its workspace was removed. Stop working and end your turn.`);
}

export function removeWorktreePath(slug: string, path: string, clone = clonePath(slug)) {
  if (existsSync(clone)) run(["git", "-C", clone, "worktree", "remove", "--force", path]);
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  if (existsSync(clone)) run(["git", "-C", clone, "worktree", "prune"]);
}

export function removeWorkspace(job: Job) {
  if (job.workspace) removeWorktreePath(job.repo, job.workspace.path);
  const sync = join(PATHS.worktrees, `${job.id}-sync`);
  if (existsSync(sync)) removeWorktreePath(job.repo, sync);
}

/** What the worktree sweep talks to: the worktrees folder, job records and the removal. Tests swap these out. */
export type SweepIO = {
  root: string;
  loadJob: (id: string) => Job | null;
  remove: (slug: string, path: string) => void;
};
const realSweepIO = (): SweepIO => ({ root: PATHS.worktrees, loadJob, remove: removeWorktreePath });

/** A removal error as the state and the digest keep it: the code (EACCES), or the message's first line without paths. */
export function errorCode(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (typeof code === "string" && code) return code;
  return String((e as Error)?.message ?? e).split("\n")[0].replace(/(^|[\s'"(=])\/[^\s'")]*/g, "$1<path>").trim().slice(0, 120) || "unknown error";
}

/**
 * Remove what finish() or the reaper left behind: directories in the worktrees folder named `<id>` or `<id>-sync`
 * whose job exists and is finished. Active jobs' directories and directories that match no job are never touched.
 * Returns what it removed and what it couldn't remove, with the error.
 */
export function sweepWorktrees(io: SweepIO = realSweepIO()): { removed: string[]; failed: Omit<StuckWorktree, "since">[] } {
  const removed: string[] = [];
  const failed: Omit<StuckWorktree, "since">[] = [];
  if (!existsSync(io.root)) return { removed, failed };
  const find = (id: string) => (JOB_ID_RE.test(id) ? io.loadJob(id) : null);
  const entries = readdirSync(io.root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    // A job id could itself end in "-sync", so the exact name wins.
    const job = find(name) ?? (name.endsWith("-sync") ? find(name.slice(0, -"-sync".length)) : null);
    if (!job || ACTIVE.includes(job.status)) continue;
    const path = join(io.root, name);
    try {
      io.remove(job.repo, path);
      if (existsSync(path)) throw new Error("still there after removal");
      removed.push(path);
    } catch (e) {
      failed.push({ path, jobId: job.id, error: errorCode(e) });
    }
  }
  return { removed, failed };
}
