import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATHS, type Config } from "./config";
import { firstErrorLine, type UpkeepReport } from "./faults";
import { dataOf, failedBlocks, graphql, prsForHead, prView, type GraphqlResult, type PrInfo } from "./github";
import { run, runOk } from "./sh";
import { assertNotSelf } from "./repos";
import { updateJob, type Job } from "./store";
import { clonePath, deleteLocalBranch, ensureClone, prepareWorkspace, REMOTE_GIT_TIMEOUT_MS, remoteHas, removeWorktreePath } from "./workspace";

export class StackBlocked extends Error {
  constructor(public code: "STACK_CONFLICT" | "STACK_REJECTED", message: string) {
    super(message);
  }
}

/**
 * The workspace step for every job. Plan and implement jobs first bring the improvement stack up to date
 * with the default branch and check it for conflicts; no vision work or implementation starts until the
 * stack merges cleanly with the default branch.
 */
export function prepareJobWorkspace(job: Job, cfg: Config): NonNullable<Job["workspace"]> & { stack?: StackStatus } {
  assertNotSelf(cfg, job.repo);
  if (job.mode === "task" || (job.workspace && existsSync(job.workspace.path))) return prepareWorkspace(job, cfg);
  const st = prepareStack(job.repo, job.defaultBranch, cfg);
  // Append the note to the fresh record: `job` was loaded before prepareStack, and the worker may have beaten meanwhile.
  const note = `${new Date().toISOString()} stack ${st.status}${st.detail ? `: ${st.detail.split("\n")[0]}` : ""}`;
  job.notes = [...(job.notes ?? []), note].slice(-40);
  updateJob(job.id, (j) => void (j.notes = [...(j.notes ?? []), note].slice(-40)));
  if (st.status === "conflict")
    throw new StackBlocked(
      "STACK_CONFLICT",
      [
        `New commits on ${st.defaultBranch} conflict with ${st.stackBranch}. Resolve this before any other work:`,
        `  1. agentctl stack sync ${job.id}    (prints a worktree path with the merge in progress and the conflicted files)`,
        `  2. resolve the conflicts there, keeping the intent of both sides`,
        `  3. run the relevant tests with agentctl heavy`,
        `  4. git add <files> && git commit --no-edit`,
        `  5. agentctl stack push-sync ${job.id}`,
        `  6. agentctl workspace ${job.id}    (again)`,
        "",
        st.detail ?? "",
      ].join("\n"),
    );
  if (st.status === "rejected")
    throw new StackBlocked(
      "STACK_REJECTED",
      `The owner closed umbrella PR #${st.umbrella?.number} without merging it, so the improvement agent is paused for this repo. Don't plan or implement anything: add the agent:paused label to the vision issue, comment there asking whether to resume and what to change, take the needs-human path for this job's issue (if it has one), and finish with --status blocked.`,
    );
  return { ...prepareWorkspace(job, cfg), stack: st };
}

/**
 * The improvement stack: one long-lived branch per repo (cfg.stackBranch) that agents squash-merge
 * reviewed improvements into, plus one "umbrella" PR from it into the default branch. Only the owner
 * merges the umbrella. These helpers keep the branch healthy so workers don't hand-roll git.
 */
export type StackStatus = {
  status: "ok" | "created" | "synced" | "reset" | "conflict" | "rejected";
  stackBranch: string;
  defaultBranch: string;
  ahead?: number;
  behind?: number;
  umbrella?: { number: number; url: string; state: string };
  detail?: string;
};

/**
 * What the stack's git operations talk to outside the clone itself: the clone (fetched), the umbrella PR lookup on
 * GitHub, the folder temporary worktrees go in, their removal, and how long one fetch or push may take. Tests swap
 * these out (tests/stackgit.test.ts).
 */
export type StackIO = {
  ensureClone: (slug: string, cfg: Config) => string;
  prsForHead: typeof prsForHead;
  worktrees: string;
  removeWorktree: (slug: string, path: string) => void;
  remoteTimeoutMs: number;
};

export const realStackIO: StackIO = { ensureClone, prsForHead, worktrees: PATHS.worktrees, removeWorktree: removeWorktreePath, remoteTimeoutMs: REMOTE_GIT_TIMEOUT_MS };

const count = (clone: string, range: string) => Number(runOk(["git", "-C", clone, "rev-list", "--count", range]).trim());
/** A git command that talks to origin (a fetch or a push), with a time limit. Throws when it fails or runs out of time. */
const remoteGit = (cwd: string, args: string[], timeoutMs: number) => runOk(["git", "-C", cwd, ...args], { timeoutMs });

export function prepareStack(slug: string, def: string, cfg: Config, io: StackIO = realStackIO): StackStatus {
  const clone = io.ensureClone(slug, cfg);
  const fetch = () => remoteGit(clone, ["fetch", "origin", "--prune", "--quiet"], io.remoteTimeoutMs);
  const stack = cfg.stackBranch;
  const base: StackStatus = { status: "ok", stackBranch: stack, defaultBranch: def };
  const latest = io.prsForHead(slug, stack, "all")[0];
  const umbrella = latest ? { number: latest.number, url: latest.url, state: latest.state } : undefined;

  if (!remoteHas(clone, stack)) {
    remoteGit(clone, ["push", "--quiet", "origin", `refs/remotes/origin/${def}:refs/heads/${stack}`], io.remoteTimeoutMs);
    fetch();
    return { ...base, status: "created", ahead: 0, behind: 0, detail: `created ${stack} from ${def}` };
  }

  const ahead = count(clone, `origin/${def}..origin/${stack}`);
  if (latest?.state === "CLOSED" && ahead > 0) {
    return { ...base, status: "rejected", ahead, umbrella, detail: `umbrella PR #${latest.number} was closed without merging` };
  }
  if (latest?.state === "MERGED") {
    const head = runOk(["git", "-C", clone, "rev-parse", `origin/${stack}`]).trim();
    if (head === latest.headRefOid) {
      // Everything on the stack landed (often squash-merged): start a fresh stack from the default branch.
      remoteGit(clone, ["push", "--quiet", "--force", "origin", `refs/remotes/origin/${def}:refs/heads/${stack}`], io.remoteTimeoutMs);
      fetch();
      return { ...base, status: "reset", ahead: 0, behind: 0, umbrella, detail: `umbrella #${latest.number} merged; restarted ${stack} from ${def}` };
    }
  }

  const behind = count(clone, `origin/${stack}..origin/${def}`);
  if (behind === 0) return { ...base, status: "ok", ahead, behind, umbrella };

  // The default branch moved: merge it into the stack (never rebase; the stack is shared history).
  const tmp = join(io.worktrees, `stack-sync-${slug.replace("/", "-")}-${Date.now()}`);
  runOk(["git", "-C", clone, "worktree", "add", "--detach", tmp, `origin/${stack}`]);
  try {
    const m = run(["git", "-C", tmp, "merge", "--no-ff", "--no-edit", "-m", `Merge ${def} into ${stack}`, `origin/${def}`]);
    if (m.code !== 0) {
      run(["git", "-C", tmp, "merge", "--abort"]);
      return { ...base, status: "conflict", ahead, behind, umbrella, detail: (m.stdout + m.stderr).trim().slice(-1500) };
    }
    remoteGit(tmp, ["push", "--quiet", "origin", `HEAD:refs/heads/${stack}`], io.remoteTimeoutMs);
    fetch();
    return { ...base, status: "synced", ahead, behind, umbrella, detail: `merged ${behind} new ${def} commit(s) into ${stack}` };
  } finally {
    io.removeWorktree(slug, tmp);
  }
}

/** For a `conflict`: a worktree with the merge of the default branch into the stack left in progress. */
export function syncWorktree(job: Job, cfg: Config, io: StackIO = realStackIO): { path: string; conflicted: string[] } {
  const clone = io.ensureClone(job.repo, cfg);
  const path = join(io.worktrees, `${job.id}-sync`);
  if (!existsSync(path)) {
    runOk(["git", "-C", clone, "worktree", "add", "-B", `agent/stack-sync-${job.issue ?? "x"}`, path, `origin/${cfg.stackBranch}`]);
    run(["git", "-C", path, "merge", "--no-ff", "--no-edit", "-m", `Merge ${job.defaultBranch} into ${cfg.stackBranch}`, `origin/${job.defaultBranch}`]);
  }
  const conflicted = runOk(["git", "-C", path, "diff", "--name-only", "--diff-filter=U"]).trim().split("\n").filter(Boolean);
  return { path, conflicted };
}

/** Push a resolved sync worktree to the stack branch, but only as a fast-forward that contains the default branch. */
export function pushSync(job: Job, cfg: Config, io: StackIO = realStackIO): string {
  const path = join(io.worktrees, `${job.id}-sync`);
  if (!existsSync(path)) throw new Error("no sync worktree for this job (run `agentctl stack sync <job-id>` first)");
  if (run(["git", "-C", path, "rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0) throw new Error("the merge is still in progress: resolve, `git add`, and `git commit` first");
  if (runOk(["git", "-C", path, "status", "--porcelain"]).trim()) throw new Error("the sync worktree has uncommitted changes");
  remoteGit(path, ["fetch", "origin", "--quiet"], io.remoteTimeoutMs);
  for (const ref of [`origin/${cfg.stackBranch}`, `origin/${job.defaultBranch}`]) {
    if (run(["git", "-C", path, "merge-base", "--is-ancestor", ref, "HEAD"]).code !== 0) throw new Error(`HEAD does not contain ${ref}; refusing to push`);
  }
  remoteGit(path, ["push", "--quiet", "origin", `HEAD:refs/heads/${cfg.stackBranch}`], io.remoteTimeoutMs);
  io.removeWorktree(job.repo, path);
  return `pushed the resolved merge to ${cfg.stackBranch}`;
}

/**
 * Squash-merge an improvement PR into the stack. Refuses anything that targets another branch. A merge that timed out may
 * still have landed, so after a failed one the PR itself says whether it did. On a PR that is already merged, this only
 * deletes its branch on origin, if an earlier run couldn't.
 */
export function mergeIntoStack(slug: string, pr: number, cfg: Config): string {
  assertNotSelf(cfg, slug);
  const v = prView(slug, pr);
  if (v.baseRefName !== cfg.stackBranch) throw new Error(`refusing: PR #${pr} targets ${v.baseRefName}, not ${cfg.stackBranch}`);
  if (!v.headRefName.startsWith("agent/imp-")) throw new Error(`refusing: PR #${pr} head ${v.headRefName} is not an agent/imp-* branch`);
  if (v.state !== "OPEN" && v.state !== "MERGED") throw new Error(`PR #${pr} is ${v.state}`);
  let merged = v.headRefOid;
  if (v.state === "OPEN") {
    try {
      // Only the head just read, so what lands is what the cleanup below takes as merged.
      runOk(["gh", "pr", "merge", String(pr), "--repo", slug, "--squash", "--match-head-commit", merged], { cwd: tmpdir() });
    } catch (e) {
      let now: ReturnType<typeof prView>;
      try {
        now = prView(slug, pr);
      } catch {
        throw new Error(`${(e as Error).message}\nPR #${pr} couldn't be read after that, so it may be merged: run this again`);
      }
      if (now.state !== "MERGED") throw e;
      merged = now.headRefOid;
    }
  }
  const left = deleteMergedHead(slug, v.headRefName, merged, cfg, v.state === "OPEN");
  return `${v.state === "MERGED" ? `#${pr} was already merged` : `squash-merged #${pr}`} into ${cfg.stackBranch}${left ? `; ${left}` : ""}`;
}

/**
 * Delete a merged PR's branch on origin, where a later job on the same issue would start from it, but only while it still
 * points at `merged`: one that has moved holds newer work. With `local`, also the clone's branch. That is for the run that
 * merged the PR: by a later one, another job may be working on a branch of that name, and ensureClone sweeps up the old
 * one anyway. Returns null when nothing is left to say, else what is left and why. Never throws: the merge itself is done.
 */
function deleteMergedHead(slug: string, branch: string, merged: string, cfg: Config, local: boolean): string | null {
  const clone = clonePath(slug);
  const tip = (ref: string) => run(["git", "-C", clone, "rev-parse", "--verify", "--quiet", ref]).stdout.trim();
  try {
    if (existsSync(join(clone, ".git"))) remoteGit(clone, ["fetch", "origin", "--prune", "--quiet"], REMOTE_GIT_TIMEOUT_MS);
    else ensureClone(slug, cfg);
    const onOrigin = tip(`refs/remotes/origin/${branch}`);
    if (onOrigin && onOrigin !== merged) return `${branch} has moved on origin since the merge, so it was kept`;
    // The lease makes origin refuse if the branch moved after that fetch.
    if (onOrigin) remoteGit(clone, ["push", "--quiet", `--force-with-lease=refs/heads/${branch}:${merged}`, "origin", `:refs/heads/${branch}`], REMOTE_GIT_TIMEOUT_MS);
  } catch (e) {
    // Without the command line, which would push the reason past the cut.
    return `${branch} couldn't be deleted on origin (${firstErrorLine((e as Error).message.replace(/^.* failed \(\d+\): /, ""))}): run this again`;
  }
  const own = local && tip(`refs/heads/${branch}`);
  if (!own) return null;
  if (own !== merged) return `the clone's ${branch} isn't what was merged, so it was kept`;
  return deleteLocalBranch(clone, branch) ? null : `the clone's ${branch} couldn't be deleted`;
}

// ---------------------------------------------------------------- umbrella bookkeeping

/**
 * What the umbrella's issue list is built from. Read with `gh api graphql` repository connections, not
 * GitHub search: search lags label edits by seconds to minutes, and a `stack pr` run right after
 * labeling once left an issue out of the umbrella, so merging the umbrella didn't close it.
 */
export type UmbrellaFacts = {
  labeled: { number: number; title: string }[]; // open issues labeled agent:stacked
  umbrellas: { number: number; url: string; state: string; body: string; mergedAt: string | null }[]; // newest first
  stackedPrs: { number: number; title: string; issue?: number; mergedAt: string }[]; // PRs merged into the stack
};

const q = (s: string) => JSON.stringify(s);

export function umbrellaFactsQuery(slugs: string[], stackBranch: string): string {
  const blocks = slugs.map((slug, i) => {
    const [owner, name] = slug.split("/");
    return `r${i}: repository(owner: ${q(owner)}, name: ${q(name)}) {
    labeled: issues(labels: ["agent:stacked"], states: OPEN, first: 100) { nodes { number title } }
    umbrellas: pullRequests(headRefName: ${q(stackBranch)}, first: 5, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number url state body mergedAt } }
    stackMerged: pullRequests(baseRefName: ${q(stackBranch)}, states: MERGED, first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title headRefName mergedAt } }
  }`;
  });
  return `query {\n  ${blocks.join("\n  ")}\n}`;
}

export function parseUmbrellaFacts(node: any): UmbrellaFacts | null {
  if (!node) return null;
  return {
    labeled: (node.labeled?.nodes ?? []).map((i: any) => ({ number: i.number, title: i.title ?? "" })),
    umbrellas: (node.umbrellas?.nodes ?? []).map((p: any) => ({ number: p.number, url: p.url, state: p.state, body: p.body ?? "", mergedAt: p.mergedAt ?? null })),
    stackedPrs: (node.stackMerged?.nodes ?? []).map((p: any) => {
      const m = String(p.headRefName ?? "").match(/^agent\/imp-(\d+)$/);
      return { number: p.number, title: p.title ?? "", mergedAt: p.mergedAt, ...(m ? { issue: Number(m[1]) } : {}) };
    }),
  };
}

/** Why one repo's umbrella facts couldn't be read. Nothing may be written from them. */
export type UnreadFacts = { unread: string };

/**
 * What umbrella bookkeeping talks to outside this module: GitHub's GraphQL API and edits, and the clone's count of
 * commits the stack has on top of the default branch. Tests swap these out (tests/umbrella.test.ts).
 */
export type UmbrellaIO = {
  graphql: (query: string) => GraphqlResult;
  closeIssue: (slug: string, number: number, comment: string) => void;
  /** Commits on the stack that aren't on `def`; 0 when there is no stack branch. */
  stackAhead: (slug: string, def: string, cfg: Config) => number;
  /** The open vision issue's number, if there is one. */
  visionIssue: (slug: string) => number | undefined;
  editPr: (slug: string, number: number, title: string, body: string) => void;
  /** Opens a PR from `head` into `base` and returns its URL. */
  createPr: (slug: string, base: string, head: string, title: string, body: string) => string;
};

/** runOk for `gh` commands that carry a comment or a title: those stay out of the error, which is cut to its first chars where it's shown. */
const ghOk = (what: string, cmd: string[], input?: string): string => {
  const r = run(cmd, { input, cwd: tmpdir() });
  if (r.code !== 0) throw new Error(`${what} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
};

export const realUmbrellaIO: UmbrellaIO = {
  graphql: (query) => graphql(query),
  closeIssue: (slug, number, comment) =>
    void ghOk(`gh issue close ${number}`, ["gh", "issue", "close", String(number), "--repo", slug, "--reason", "completed", "--comment", comment]),
  stackAhead: (slug, def, cfg) => {
    const clone = ensureClone(slug, cfg);
    return remoteHas(clone, cfg.stackBranch) ? count(clone, `origin/${def}..origin/${cfg.stackBranch}`) : 0;
  },
  visionIssue: (slug) =>
    JSON.parse(runOk(["gh", "issue", "list", "--repo", slug, "--label", "agent:vision", "--state", "open", "--json", "number", "--limit", "1"]))[0]?.number,
  editPr: (slug, number, title, body) =>
    void ghOk(`gh pr edit ${number}`, ["gh", "pr", "edit", String(number), "--repo", slug, "--title", title, "--body-file", "-"], body),
  createPr: (slug, base, head, title, body) =>
    ghOk("gh pr create", ["gh", "pr", "create", "--repo", slug, "--base", base, "--head", head, "--title", title, "--body-file", "-"], body).trim(),
};

/**
 * Umbrella facts for several repos in one GraphQL call, as strict as the Roadmap's reads: an umbrella body written from
 * a list GitHub didn't return would drop issues, and merging it wouldn't close them. No data, or an error that can't be
 * placed in one repo's block, throws with GitHub's message. A repo whose block has an error, or lacks one of its lists,
 * comes back as unread with the reason; the others are unaffected.
 */
export function readUmbrellaFacts(slugs: string[], cfg: Config, gql: UmbrellaIO["graphql"] = realUmbrellaIO.graphql): (UmbrellaFacts | UnreadFacts)[] {
  if (!slugs.length) return [];
  const res = gql(umbrellaFactsQuery(slugs, cfg.stackBranch));
  const data = dataOf(res, "umbrella read");
  const failed = failedBlocks(res.errors);
  if (failed.all) throw new Error(`umbrella read failed: ${failed.all}`);
  return slugs.map((_, i) => {
    const node = data[`r${i}`];
    if (failed.repos.has(i)) return { unread: failed.repos.get(i)! };
    if (!node) return { unread: "no data for the repo" };
    const missing = ["labeled", "umbrellas", "stackMerged"].filter((l) => !Array.isArray(node[l]?.nodes) || node[l].nodes.includes(null));
    return missing.length ? { unread: `GitHub returned no complete ${missing.join(", ")} list` } : parseUmbrellaFacts(node)!;
  });
}

const lastMerged = (f: UmbrellaFacts) => f.umbrellas.find((u) => u.state === "MERGED" && u.mergedAt);

/**
 * Open agent:stacked issues that already reached the default branch: their PR was stacked before the
 * last umbrella merged, and nothing for them was stacked since. The umbrella closes the issues it lists,
 * so these are the ones it missed.
 */
export function landedIssues(f: UmbrellaFacts): { number: number; pr: number; umbrella: number }[] {
  const last = lastMerged(f);
  if (!last) return [];
  return f.labeled.flatMap((i) => {
    const prs = f.stackedPrs.filter((p) => p.issue === i.number);
    const before = prs.find((p) => p.mergedAt <= last.mergedAt!);
    return before && !prs.some((p) => p.mergedAt > last.mergedAt!) ? [{ number: i.number, pr: before.number, umbrella: last.number }] : [];
  });
}

/**
 * The issues the umbrella should close: every open agent:stacked issue, plus any issue whose PR was
 * stacked since the last umbrella merged (in case its label is missing), minus the ones already landed.
 */
export function umbrellaEntries(f: UmbrellaFacts): { number: number; title: string }[] {
  const since = lastMerged(f)?.mergedAt;
  const landed = new Set(landedIssues(f).map((l) => l.number));
  const out = new Map(f.labeled.map((i) => [i.number, i]));
  for (const p of f.stackedPrs) if (p.issue && (!since || p.mergedAt > since) && !out.has(p.issue)) out.set(p.issue, { number: p.issue, title: p.title });
  return [...out.values()].filter((i) => !landed.has(i.number)).sort((a, b) => a.number - b.number);
}

/** Entries an umbrella PR body doesn't close yet. */
export function missingFromUmbrella(body: string, entries: { number: number }[]): number[] {
  const listed = new Set([...body.matchAll(/\bCloses #(\d+)\b/gi)].map((m) => Number(m[1])));
  return entries.map((e) => e.number).filter((n) => !listed.has(n));
}

/**
 * Create or refresh the umbrella PR (stack -> default) listing every stacked improvement. Its whole body comes from the
 * facts, so facts that couldn't be read in full throw, and the PR stays as it is.
 */
export function ensureUmbrella(slug: string, def: string, cfg: Config, facts?: UmbrellaFacts, io: UmbrellaIO = realUmbrellaIO): { number: number; url: string; created: boolean; stacked: number } | null {
  const stack = cfg.stackBranch;
  if (io.stackAhead(slug, def, cfg) === 0) return null;
  const f = facts ?? readUmbrellaFacts([slug], cfg, io.graphql)[0]!;
  if ("unread" in f) throw new Error(`umbrella PR of ${slug} left as is, its stack couldn't be read: ${f.unread}`);
  const stacked = umbrellaEntries(f);
  const vision = io.visionIssue(slug);
  const body = [
    `Improvements made by the build-workflow improvement agent. Each one was filed as an issue, implemented in its own PR into \`${stack}\`, reviewed by a second model, and verified before it was stacked here.`,
    "",
    `**Merging this PR lands all of them on \`${def}\`.** The issues below then close automatically. To drop a change, revert its squash commit on \`${stack}\` before merging. Closing this PR without merging pauses the improvement agent for this repo.`,
    "",
    "## Stacked improvements",
    ...(stacked.length ? stacked.map((i) => `- Closes #${i.number} — ${i.title}`) : ["- (none labeled yet)"]),
    "",
    vision ? `Vision and roadmap: #${vision}` : "",
    "",
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\n");
  const title = `🤖 Agent improvements (${stacked.length} stacked)`;
  const open = f.umbrellas.find((u) => u.state === "OPEN");
  if (open) {
    io.editPr(slug, open.number, title, body);
    return { number: open.number, url: open.url, created: false, stacked: stacked.length };
  }
  const url = io.createPr(slug, def, stack, title, body);
  return { number: Number(url.split("/").pop()), url, created: true, stacked: stacked.length };
}

/**
 * Pump step: keep umbrella PRs in line with what's stacked. Refreshes an open umbrella whose body misses
 * a stacked issue, and closes stacked issues an already-merged umbrella should have closed. A repo whose facts couldn't
 * be read is reported and left alone. `report` gets each repo's outcome: its error, or null when its check worked. A
 * read that fails for every repo throws, with nothing reported.
 */
export function reconcileUmbrellas(repos: { slug: string; defaultBranch: string }[], cfg: Config, dryRun = false, io: UmbrellaIO = realUmbrellaIO, report: UpkeepReport = () => {}): string[] {
  const facts = readUmbrellaFacts(repos.map((r) => r.slug), cfg, io.graphql);
  const out: string[] = [];
  repos.forEach((r, i) => {
    const f = facts[i]!;
    try {
      if ("unread" in f) throw new Error(`left as is, its stack couldn't be read: ${f.unread}`);
      for (const l of landedIssues(f)) {
        if (!dryRun)
          io.closeIssue(r.slug, l.number,
            `🤖 This landed on \`${r.defaultBranch}\` when umbrella PR #${l.umbrella} merged (it was stacked via #${l.pr}). The umbrella didn't list it, so GitHub didn't close it; closing it now.`);
        out.push(`${r.slug}#${l.number}: closed, landed with umbrella #${l.umbrella}`);
      }
      const open = f.umbrellas.find((u) => u.state === "OPEN");
      const missing = open ? missingFromUmbrella(open.body, umbrellaEntries(f)) : [];
      if (open && missing.length) {
        if (!dryRun) ensureUmbrella(r.slug, r.defaultBranch, cfg, f, io);
        out.push(`${r.slug}: umbrella #${open.number} refreshed to add ${missing.map((n) => `#${n}`).join(", ")}`);
      }
      report(r.slug, null);
    } catch (e) {
      const error = firstErrorLine((e as Error).message);
      out.push(`${r.slug}: umbrella check failed: ${error}`);
      report(r.slug, error);
    }
  });
  return out;
}
