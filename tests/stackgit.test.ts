import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT, type Config } from "../src/config";
import type { PrInfo } from "../src/github";
import { run, runOk } from "../src/sh";
import { prepareStack, pushSync, realStackIO, syncWorktree, type StackIO } from "../src/stack";
import type { Job } from "../src/store";
import { removeWorktreePath } from "../src/workspace";

// The stack's git operations against a real bare "origin" in a temp dir: no network, no gh, no ~/.agent-workflow.
const SLUG = "test-owner/stack-fixture";
const STACK = "agent/improvements";
const cfg = { stackBranch: STACK } as unknown as Config;

const fixtures: string[] = [];
afterEach(() => fixtures.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "stackgit-"));
  fixtures.push(dir);
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone"); // the agent's clone, as ensureClone leaves it
  const dev = join(dir, "dev"); // someone else pushing to origin: the owner, or another job
  const worktrees = join(dir, "worktrees");
  mkdirSync(worktrees);
  const git = (cwd: string, ...a: string[]) => runOk(["git", "-C", cwd, ...a]).trim();
  // The merges prepareStack and syncWorktree make need a committer, which CI runners don't configure.
  const identify = (repo: string) => (git(repo, "config", "user.name", "t"), git(repo, "config", "user.email", "t@t"));
  runOk(["git", "init", "-q", "--bare", "-b", "main", origin]);
  runOk(["git", "clone", "-q", origin, dev]);
  identify(dev);
  const commit = (branch: string, file: string, text: string) => {
    git(dev, "fetch", "-q", "origin");
    if (run(["git", "-C", dev, "rev-parse", "-q", "--verify", `refs/remotes/origin/${branch}`]).code === 0) git(dev, "checkout", "-q", "-B", branch, `origin/${branch}`);
    else git(dev, "checkout", "-q", "-B", branch);
    writeFileSync(join(dev, file), text);
    git(dev, "add", file);
    git(dev, "commit", "-qm", `${branch}: ${file}`);
    git(dev, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    return git(dev, "rev-parse", "HEAD");
  };
  commit("main", "a", "a1\n");
  runOk(["git", "clone", "-q", origin, clone]);
  identify(clone);

  let prs: PrInfo[] = [];
  const umbrella = (state: string, headRefOid: string) => (prs = [{ number: 9, url: "u9", state, headRefOid, baseRefName: "main", headRefName: STACK }]);
  const removed: { path: string; mergeInProgress: boolean }[] = [];
  const io: StackIO = {
    ensureClone: () => (git(clone, "fetch", "origin", "--prune", "--quiet"), clone),
    prsForHead: (slug, head, state) => {
      expect([slug, head, state]).toEqual([SLUG, STACK, "all"]);
      return prs;
    },
    worktrees,
    remoteTimeoutMs: 60_000,
    removeWorktree: (slug, path) => {
      removed.push({ path, mergeInProgress: run(["git", "-C", path, "rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0 });
      removeWorktreePath(slug, path, clone);
    },
  };
  /** A ref as the bare origin has it, or null. */
  const ref = (branch: string) => {
    const r = run(["git", "-C", origin, "rev-parse", "-q", "--verify", `refs/heads/${branch}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const isAncestor = (a: string, b: string) => run(["git", "-C", origin, "merge-base", "--is-ancestor", a, b]).code === 0;
  const parents = (sha: string) => git(origin, "rev-list", "--parents", "-n", "1", sha).split(" ").slice(1);
  const show = (sha: string, file: string) => git(origin, "show", `${sha}:${file}`);
  const leftovers = () => ({
    dirs: readdirSync(worktrees),
    worktrees: git(clone, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length,
  });
  const job = (id: string): Job => ({ id, mode: "implement", repo: SLUG, issue: 38, defaultBranch: "main" }) as unknown as Job;
  return { dir, clone, dev, worktrees, git, commit, umbrella, io, removed, ref, isAncestor, parents, show, leftovers, job };
}

/** A stack with one commit of its own, then `main` moved on in a different file (or the same line, to conflict). */
function stacked(conflicting = false) {
  const t = setup();
  t.git(t.dev, "push", "-q", "origin", `main:refs/heads/${STACK}`);
  const own = t.commit(STACK, conflicting ? "a" : "s", "stack\n");
  const main = t.commit("main", conflicting ? "a" : "m", "main\n");
  return { ...t, own, main };
}

describe("prepareStack", () => {
  test("created: with no stack branch on origin, it creates one at origin/main", () => {
    const t = setup();
    const st = prepareStack(SLUG, "main", cfg, t.io);
    expect(st).toMatchObject({ status: "created", stackBranch: STACK, defaultBranch: "main", ahead: 0, behind: 0 });
    expect(t.ref(STACK)).toBe(t.ref("main"));
  });

  test("ok: a stack that already contains main is left alone, with ahead and behind counted", () => {
    const t = setup();
    t.git(t.dev, "push", "-q", "origin", `main:refs/heads/${STACK}`);
    t.commit(STACK, "s1", "1\n");
    const head = t.commit(STACK, "s2", "2\n");
    t.umbrella("OPEN", head);
    expect(prepareStack(SLUG, "main", cfg, t.io)).toMatchObject({ status: "ok", ahead: 2, behind: 0, umbrella: { number: 9, state: "OPEN" } });
    expect(t.ref(STACK)).toBe(head);
    expect(t.removed).toEqual([]);
  });

  test("synced: a moved main is merged into the stack (--no-ff, never rebased), pushed, and the temp worktree removed", () => {
    const t = stacked();
    const st = prepareStack(SLUG, "main", cfg, t.io);
    expect(st).toMatchObject({ status: "synced", ahead: 1, behind: 1 });
    const head = t.ref(STACK)!;
    // A merge commit whose first parent is the old stack head: shared history isn't rewritten.
    expect(t.parents(head)).toEqual([t.own, t.main]);
    expect(t.isAncestor(t.own, head) && t.isAncestor(t.main, head)).toBe(true);
    expect([t.show(head, "s"), t.show(head, "m")]).toEqual(["stack", "main"]);
    expect(t.ref("main")).toBe(t.main);
    expect(t.removed).toHaveLength(1);
    expect(t.removed[0].path).toStartWith(join(t.worktrees, "stack-sync-test-owner-stack-fixture-"));
    expect(t.leftovers()).toEqual({ dirs: [], worktrees: 1 });
  });

  test("conflict: nothing is pushed, the merge is aborted before the temp worktree goes, and detail names the conflict", () => {
    const t = stacked(true);
    const st = prepareStack(SLUG, "main", cfg, t.io);
    expect(st).toMatchObject({ status: "conflict", ahead: 1, behind: 1 });
    expect(st.detail).toContain("CONFLICT");
    expect(st.detail).toContain("a");
    expect(t.ref(STACK)).toBe(t.own);
    expect(t.ref("main")).toBe(t.main);
    expect(t.removed).toEqual([{ path: expect.stringContaining("stack-sync-"), mergeInProgress: false }]);
    expect(t.leftovers()).toEqual({ dirs: [], worktrees: 1 });
  });

  test("rejected: a closed umbrella with the stack ahead of main pushes nothing", () => {
    const t = stacked();
    t.umbrella("CLOSED", t.own);
    expect(prepareStack(SLUG, "main", cfg, t.io)).toMatchObject({ status: "rejected", ahead: 1, umbrella: { number: 9, state: "CLOSED" } });
    expect(t.ref(STACK)).toBe(t.own);
    expect(t.removed).toEqual([]);
  });

  test("reset: a merged umbrella whose head is still the stack's restarts the stack from main", () => {
    const t = stacked();
    t.umbrella("MERGED", t.own); // squash-merged: main doesn't contain the stack's commits
    expect(prepareStack(SLUG, "main", cfg, t.io)).toMatchObject({ status: "reset", ahead: 0, behind: 0, umbrella: { state: "MERGED" } });
    expect(t.ref(STACK)).toBe(t.main);
  });

  test("no reset: commits stacked after the umbrella merged survive, merged with main instead of force-reset", () => {
    const t = setup();
    t.git(t.dev, "push", "-q", "origin", `main:refs/heads/${STACK}`);
    const landed = t.commit(STACK, "s", "landed\n");
    t.umbrella("MERGED", landed);
    const main = t.commit("main", "s", "landed\n"); // the umbrella's squash commit
    const later = t.commit(STACK, "later", "later\n"); // stacked after the merge
    expect(prepareStack(SLUG, "main", cfg, t.io)).toMatchObject({ status: "synced", ahead: 2, behind: 1 });
    const head = t.ref(STACK)!;
    expect(t.isAncestor(later, head) && t.isAncestor(main, head)).toBe(true);
    expect(t.show(head, "later")).toBe("later");
  });
});

describe("syncWorktree and pushSync", () => {
  test("syncWorktree leaves the merge in progress and lists the conflicted files", () => {
    const t = stacked(true);
    const { path, conflicted } = syncWorktree(t.job("j1"), cfg, t.io);
    expect(path).toBe(join(t.worktrees, "j1-sync"));
    expect(conflicted).toEqual(["a"]);
    expect(run(["git", "-C", path, "rev-parse", "-q", "--verify", "MERGE_HEAD"]).code).toBe(0);
    expect(t.git(path, "branch", "--show-current")).toBe("agent/stack-sync-38");
    // Called again, it reports the same worktree without starting over.
    expect(syncWorktree(t.job("j1"), cfg, t.io)).toEqual({ path, conflicted: ["a"] });
    expect(t.ref(STACK)).toBe(t.own);
  });

  /** A conflicting sync, resolved and committed in the sync worktree, ready to push. */
  function resolved() {
    const t = stacked(true);
    const { path } = syncWorktree(t.job("j1"), cfg, t.io);
    writeFileSync(join(path, "a"), "stack and main\n");
    t.git(path, "add", "a");
    t.git(path, "commit", "-q", "--no-edit");
    return { ...t, path };
  }

  test("pushSync refuses without a sync worktree", () => {
    const t = stacked(true);
    expect(() => pushSync(t.job("j1"), cfg, t.io)).toThrow("no sync worktree");
  });

  test("pushSync refuses while the merge is still in progress", () => {
    const t = stacked(true);
    const { path } = syncWorktree(t.job("j1"), cfg, t.io);
    expect(() => pushSync(t.job("j1"), cfg, t.io)).toThrow("still in progress");
    expect(t.ref(STACK)).toBe(t.own);
    expect(existsSync(path)).toBe(true);
  });

  test("pushSync refuses with uncommitted changes", () => {
    const t = resolved();
    writeFileSync(join(t.path, "stray"), "x");
    expect(() => pushSync(t.job("j1"), cfg, t.io)).toThrow("uncommitted changes");
    expect(t.ref(STACK)).toBe(t.own);
  });

  test("pushSync refuses a HEAD that doesn't contain the stack's current head", () => {
    const t = resolved();
    const moved = t.commit(STACK, "other", "stacked meanwhile\n");
    expect(() => pushSync(t.job("j1"), cfg, t.io)).toThrow(`HEAD does not contain origin/${STACK}`);
    expect(t.ref(STACK)).toBe(moved);
  });

  test("pushSync refuses a HEAD that doesn't contain main's current head", () => {
    const t = resolved();
    t.commit("main", "m2", "main moved again\n");
    expect(() => pushSync(t.job("j1"), cfg, t.io)).toThrow("HEAD does not contain origin/main");
    expect(t.ref(STACK)).toBe(t.own);
  });

  test("pushSync pushes the resolved merge as a fast-forward and removes the worktree", () => {
    const t = resolved();
    const head = t.git(t.path, "rev-parse", "HEAD");
    expect(pushSync(t.job("j1"), cfg, t.io)).toBe(`pushed the resolved merge to ${STACK}`);
    expect(t.ref(STACK)).toBe(head);
    expect(t.parents(head)).toEqual([t.own, t.main]);
    expect(t.show(head, "a")).toBe("stack and main");
    expect(existsSync(t.path)).toBe(false);
    expect(t.leftovers()).toEqual({ dirs: [], worktrees: 1 });
  });
});

describe("an origin that never answers (#143)", () => {
  // git runs these on "origin" for a fetch and a push; a hung one stands in for a connection that went dead.
  const HANG = "sleep 20; true";
  const hang = (t: ReturnType<typeof setup>, what: "uploadpack" | "receivepack") => {
    t.git(t.clone, "config", `remote.origin.${what}`, HANG);
    t.io.remoteTimeoutMs = 500;
  };
  const quick = (f: () => unknown) => {
    const start = performance.now();
    expect(f).toThrow("failed (124): timed out after 0.5 s");
    expect(performance.now() - start).toBeLessThan(10_000);
  };

  test("creating the stack: a hung push fails at the limit", () => {
    const t = setup();
    hang(t, "receivepack");
    quick(() => prepareStack(SLUG, "main", cfg, t.io));
    expect(t.ref(STACK)).toBeNull();
  });

  test("creating the stack: a hung fetch after the push fails at the limit, and the next run carries on", () => {
    const t = setup();
    const ensureClone = t.io.ensureClone;
    t.io.ensureClone = (...a) => {
      const clone = ensureClone(...a);
      hang(t, "uploadpack");
      return clone;
    };
    quick(() => prepareStack(SLUG, "main", cfg, t.io));
    t.git(t.clone, "config", "--unset", "remote.origin.uploadpack");
    t.io.ensureClone = ensureClone;
    expect(prepareStack(SLUG, "main", cfg, t.io).status).toBe("ok");
  });

  test("merging the default branch in: a hung push fails at the limit and leaves no worktree", () => {
    const t = stacked();
    hang(t, "receivepack");
    quick(() => prepareStack(SLUG, "main", cfg, t.io));
    expect(t.leftovers()).toEqual({ dirs: [], worktrees: 1 });
    expect(t.ref(STACK)).toBe(t.own);
  });

  test("pushSync: a hung fetch or push fails at the limit and keeps the resolved worktree", () => {
    for (const what of ["uploadpack", "receivepack"] as const) {
      const t = stacked();
      const job = t.job("j1");
      const { path } = syncWorktree(job, cfg, t.io);
      hang(t, what);
      quick(() => pushSync(job, cfg, t.io));
      expect(existsSync(path)).toBe(true);
    }
  });

  test("every fetch and push in src/stack.ts goes through the limited helper, with ensureClone's limit", () => {
    expect(realStackIO.remoteTimeoutMs).toBe(10 * 60_000);
    const lines = readFileSync(join(REPO_ROOT, "src", "stack.ts"), "utf8").split("\n").filter((l) => /"(fetch|push|pull|clone|ls-remote)"/.test(l) && !l.trimStart().startsWith("//"));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => !l.includes("remoteGit("))).toEqual([]);
  });
});
