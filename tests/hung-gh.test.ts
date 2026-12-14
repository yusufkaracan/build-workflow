import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";
import { GH_TIMEOUT_MS, run, runOk } from "../src/sh";

// A `gh` whose connection hangs (#143): every call must come back by itself, and what it stalls must go on. The fake
// `gh` sleeps far longer than any limit here, and AGENT_GH_TIMEOUT_MS shortens the default one, so no test waits 60 s.
const dirs: string[] = [];
const scratch = (name: string) => {
  const d = mkdtempSync(join(tmpdir(), `${name}-`));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const HANG_S = 20;
const LIMIT_MS = 300;
const script = (file: string, body: string) => {
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
};
/** A folder holding a `gh` that answers what `answers` (bash) does and hangs on anything else. */
function fakeGh(answers = ""): string {
  const bin = scratch("hung-gh-bin");
  script(join(bin, "gh"), `${answers}\nexec sleep ${HANG_S}`);
  return bin;
}
const timed = <T>(f: () => T): { r: T; ms: number } => {
  const t = performance.now();
  const r = f();
  return { r, ms: performance.now() - t };
};

/** run() in a fresh process with the fake `gh` first on PATH. */
function runIn(bin: string, cmd: string[], opts: object = {}, env: Record<string, string> = {}) {
  const code = `import { run } from ${JSON.stringify(join(REPO_ROOT, "src", "sh.ts"))};
const t = performance.now(); const r = run(${JSON.stringify(cmd)}, ${JSON.stringify(opts)});
console.log(JSON.stringify({ ...r, ms: performance.now() - t }));`;
  const p = Bun.spawnSync([process.execPath, "-e", code], {
    env: { ...process.env, AGENT_GH_TIMEOUT_MS: String(LIMIT_MS), ...env, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
  });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return JSON.parse(p.stdout.toString()) as { code: number; stdout: string; stderr: string; ms: number };
}

describe("run()'s time limit", () => {
  test("gh without timeoutMs ends at the default limit, with code 124 and a stderr that says so", () => {
    const r = runIn(fakeGh(), ["gh", "issue", "view", "5"]);
    expect(r).toMatchObject({ code: 124, stderr: "timed out after 0.3 s" });
    expect(r.ms).toBeLessThan(5_000);
  });

  test("a gh that ignores SIGTERM ends at the limit too", () => {
    const r = runIn(fakeGh("trap '' TERM"), ["gh", "x"]);
    expect(r.code).toBe(124);
    expect(r.ms).toBeLessThan(5_000);
  });

  test("the default is 60 s, and an unusable override doesn't change or lift it", () => {
    expect(GH_TIMEOUT_MS).toBe(60_000);
    for (const bad of ["", "0", "-5", "x", "1.5", "2147483648", "9".repeat(309)]) {
      const code = `import { defaultTimeoutMs } from ${JSON.stringify(join(REPO_ROOT, "src", "sh.ts"))}; console.log(defaultTimeoutMs(["gh"]), defaultTimeoutMs(["git"]));`;
      const p = Bun.spawnSync([process.execPath, "-e", code], { env: { ...process.env, AGENT_GH_TIMEOUT_MS: bad } });
      expect(p.stdout.toString().trim()).toBe("60000 undefined");
    }
  });

  test("an explicit timeoutMs wins over the default, shorter or longer", () => {
    const shorter = runIn(fakeGh(), ["gh", "x"], { timeoutMs: 200 }, { AGENT_GH_TIMEOUT_MS: "15000" });
    expect(shorter).toMatchObject({ code: 124, stderr: "timed out after 0.2 s" });
    expect(shorter.ms).toBeLessThan(5_000);
    const slow = fakeGh("sleep 1; echo done; exit 0");
    expect(runIn(slow, ["gh", "x"], { timeoutMs: 15_000 })).toMatchObject({ code: 0, stdout: "done\n", stderr: "" });
  });

  test("another command without a timeoutMs still has no limit", () => {
    expect(runIn(fakeGh(), ["bash", "-c", "sleep 1; echo slow"])).toMatchObject({ code: 0, stdout: "slow\n", stderr: "" });
  });

  test("what the command printed is kept, after the line naming the timeout", () => {
    const r = run(["bash", "-c", "echo partial; echo 'warning: x' >&2; exec sleep 20"], { timeoutMs: LIMIT_MS });
    expect(r).toEqual({ code: 124, stdout: "partial\n", stderr: "timed out after 0.3 s\nwarning: x\n" });
  });

  test("a command that exits 0 on the limit's SIGTERM still timed out", () => {
    const r = run(["bash", "-c", "trap 'exit 0' TERM; sleep 20 & wait"], { timeoutMs: LIMIT_MS });
    expect(r).toMatchObject({ code: 124, stderr: "timed out after 0.3 s" });
  });

  test("a child left holding the output doesn't keep run() past the limit", () => {
    const { r, ms } = timed(() => run(["bash", "-c", "sleep 20; echo never"], { timeoutMs: LIMIT_MS }));
    expect(r.code).toBe(124);
    expect(ms).toBeLessThan(5_000);
  });

  test("a failure or a kill that isn't the limit says nothing about a timeout", () => {
    expect(run(["bash", "-c", "echo no >&2; exit 3"], { timeoutMs: 15_000 })).toEqual({ code: 3, stdout: "", stderr: "no\n" });
    expect(run(["bash", "-c", "kill -9 $$"], { timeoutMs: 15_000 })).toEqual({ code: 124, stdout: "", stderr: "" });
  });

  test("runOk's error names the timeout", () => {
    expect(() => runOk(["sleep", "20"], { timeoutMs: LIMIT_MS })).toThrow("sleep 20 failed (124): timed out after 0.3 s");
  });
});

/** A scratch state folder with one repo checkout (o/r1), and `agentctl` on it with the fake `gh` and no real `claude`. */
function setup(answers: string, machine: object = {}) {
  const home = scratch("hung-gh");
  const grind = scratch("hung-gh-repos");
  const repo = join(grind, "r1");
  mkdirSync(repo);
  runOk(["git", "init", "-q", repo]);
  runOk(["git", "-C", repo, "remote", "add", "origin", "https://github.com/o/r1.git"]);
  writeFileSync(join(home, "config.json"), JSON.stringify({ grindDir: grind, owners: ["o"], ...machine }));
  const bin = fakeGh(answers);
  script(join(bin, "claude"), "exit 1"); // an unknown sign-in: holds nothing
  const agentctl = (args: string[], env: Record<string, string> = {}) =>
    timed(() =>
      Bun.spawnSync([process.execPath, join(REPO_ROOT, "agentctl.ts"), ...args], {
        env: { ...process.env, AGENT_HOME: home, AGENT_GH_TIMEOUT_MS: String(LIMIT_MS), ...env, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
      }));
  const json = (...p: string[]) => JSON.parse(readFileSync(join(home, ...p), "utf8"));
  const job = (id: string, over: object) => {
    mkdirSync(join(home, "jobs"), { recursive: true });
    writeFileSync(join(home, "jobs", `${id}.json`), JSON.stringify({ id, mode: "implement", repo: "o/r1", issue: 5, defaultBranch: "main", status: "running", attempt: 1, notes: [], ...over }));
  };
  return { home, agentctl, json, job };
}

describe("agentctl with a gh that never answers", () => {
  test("pr-wait beats, ends with its error result at the deadline, and says gh timed out", () => {
    const { agentctl, json, job } = setup("", { prWait: { timeoutMinutes: 0.001, minWaitMinutes: 0, settleMinutes: 0, maxRounds: 3 } });
    const id = "20261214-0000-implement-r1-5-hung";
    const old = new Date(Date.now() - 30 * 60_000).toISOString();
    job(id, { createdAt: old, startedAt: old, heartbeatAt: old });
    const { r, ms } = agentctl(["pr-wait", "--job", id, "o/r1", "5"]);
    expect(ms).toBeLessThan(10_000);
    expect(r.exitCode).toBe(5);
    const out = JSON.parse(r.stdout.toString());
    expect(Object.keys(out).sort()).toEqual(["attempts", "detail", "next", "pr", "repo", "result"]);
    expect(out).toMatchObject({ result: "error", pr: 5, repo: "o/r1", attempts: 1, detail: "timed out after 0.3 s" });
    expect(Date.parse(json("jobs", `${id}.json`).heartbeatAt)).toBeGreaterThan(Date.parse(old));
  });

  test("a tick whose `gh issue edit` hangs logs it, finishes its pass, and releases the tick lock", () => {
    // Only the GraphQL reads and `gh repo view` answer: an empty queue, an empty stack and no vision issue.
    const graphql = { data: { o0: { id: "O" }, s0: { issueCount: 0, nodes: [] }, r0: { labeled: { nodes: [] }, umbrellas: { nodes: [] }, stackMerged: { nodes: [] }, issues: { nodes: [] } } } };
    const view = { nameWithOwner: "o/r1", isArchived: false, hasIssuesEnabled: true, viewerPermission: "ADMIN", defaultBranchRef: { name: "main" }, pushedAt: "2026-12-01T00:00:00Z" };
    const { home, agentctl, json, job } = setup(
      `case "$1 $2" in\n"api graphql") cat >/dev/null; echo '${JSON.stringify(graphql)}'; exit 0;;\n"repo view") echo '${JSON.stringify(view)}'; exit 0;;\nesac`,
      // Nothing may launch (no slots, a closed local port for the webhook), and the prune must not look at this machine's T3.
      { maxWorkers: 0, selfUpdate: false, t3WorktreePrune: false, t3Home: scratch("hung-gh-t3"), quota: { url: "http://127.0.0.1:1/" } },
    );
    mkdirSync(join(home, "secrets"));
    writeFileSync(join(home, "secrets", "webhook-url"), "https://127.0.0.1:1/hook\n");
    writeFileSync(join(home, "state.json"), JSON.stringify({ repos: {}, plansByDay: {}, lastPassAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
    const id = "20261214-0000-implement-r1-5-dead";
    const old = new Date(Date.now() - 3 * 3_600_000).toISOString();
    job(id, { createdAt: old, startedAt: old, heartbeatAt: old });
    const before = Date.now();
    const { r, ms } = agentctl(["tick"]);
    expect(r.stderr.toString()).toContain(`reap ${id}: label update failed: label edit on o/r1#5 failed: timed out after 0.3 s`);
    expect(r.exitCode).toBe(0);
    expect(ms).toBeLessThan(15_000);
    expect(json("jobs", `${id}.json`).status).toBe("stalled");
    expect(Date.parse(json("status.json").at)).toBeGreaterThanOrEqual(before);
    expect(json("status.json").decision).toBe("maxWorkers is 0, so nothing launches");
    const s = json("state.json");
    expect(Date.parse(s.lastPassAt)).toBeGreaterThanOrEqual(before);
    expect(s).not.toHaveProperty("tickFailure");
    expect(existsSync(join(home, "tick.lock"))).toBe(false);
  });

  test("with no owners set, a hung login lookup isn't reported as a logged-out gh", () => {
    const { r } = setup('[ "$1" = config ] && exit 1', { owners: [] }).agentctl(["decisions"]);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString()).toContain("can't tell whose repos to work on: `gh api user --jq .login` timed out after 0.3 s");
    expect(r.stderr.toString()).not.toContain("isn't logged in");
  });

  describe("stack merge", () => {
    const BRANCH = "agent/imp-5";
    /**
     * PR #7 (agent/imp-5 into the stack) with a real bare origin and the agents' clone of it. The fake `gh` reads the PR's
     * state from $STATE; `onMerge` (bash) is what `gh pr merge` does, after which it hangs unless it exits.
     */
    const merge = (opts: { state?: string; onMerge?: string } = {}) => {
      const dir = scratch("hung-gh-pr");
      const state = join(dir, "state");
      const merges = join(dir, "merges");
      const view = join(dir, "view");
      const t = setup(`STATE='${state}'
case "$1 $2" in
"pr view") sed "s/STATE/$(cat "$STATE")/" '${view}'; exit 0;;
"pr merge") echo "$*" > '${merges}'; ${opts.onMerge ?? 'printf MERGED > "$STATE"; exit 0'};;
esac`);
      const git = (cwd: string, ...a: string[]) => runOk(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...a]).trim();
      const origin = join(dir, "origin.git");
      const clone = join(t.home, "repos", "o", "r1");
      runOk(["git", "init", "-q", "--bare", "-b", "main", origin]);
      runOk(["git", "clone", "-q", origin, clone]);
      git(clone, "commit", "-q", "--allow-empty", "-m", "base");
      git(clone, "push", "-q", "origin", "HEAD:refs/heads/main");
      git(clone, "checkout", "-q", "-b", BRANCH);
      git(clone, "commit", "-q", "--allow-empty", "-m", "work");
      git(clone, "push", "-q", "-u", "origin", BRANCH);
      const head = git(clone, "rev-parse", "HEAD");
      writeFileSync(state, opts.state ?? "OPEN");
      writeFileSync(view, JSON.stringify({ number: 7, url: "u", state: "STATE", headRefOid: head, baseRefName: "agent/improvements", headRefName: BRANCH, mergeable: "MERGEABLE" }));
      const ref = (cwd: string) => run(["git", "-C", cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`]).stdout.trim() || null;
      return {
        git, origin, clone, head,
        go: () => {
          const { r } = t.agentctl(["stack", "merge", "o/r1", "7"], { AGENT_GH_TIMEOUT_MS: "1000" });
          return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
        },
        branches: () => ({ origin: ref(origin), clone: ref(clone) }),
        /** The last `gh pr merge` command, or null; delete the file to see whether another one runs. */
        merged: () => (existsSync(merges) ? readFileSync(merges, "utf8").trim() : null),
        forget: () => rmSync(merges),
      };
    };

    test("a merge that timed out but landed counts as merged, and its branch is deleted", () => {
      const t = merge({ onMerge: 'printf MERGED > "$STATE"' }); // lands, then hangs
      expect(t.go()).toMatchObject({ code: 0, out: "squash-merged #7 into agent/improvements" });
      expect(t.merged()).toBe(`pr merge 7 --repo o/r1 --squash --match-head-commit ${t.head}`); // never a head it didn't read
      expect(t.branches()).toEqual({ origin: null, clone: null });
    });

    test("a merge that timed out and didn't land fails with the timeout, and keeps the branch", () => {
      const t = merge({ onMerge: ":" });
      const r = t.go();
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("failed (124): timed out after 1 s");
      expect(t.branches()).toEqual({ origin: t.head, clone: t.head });
    });

    test("a branch origin won't delete is reported, and a second run only deletes it there", () => {
      const t = merge();
      t.git(t.origin, "config", "receive.denyDeletes", "true");
      const first = t.go();
      expect(first.code).toBe(0);
      expect(first.out).toStartWith("squash-merged #7 into agent/improvements; agent/imp-5 couldn't be deleted on origin (");
      expect(first.out).toEndWith("): run this again");
      expect(t.branches()).toEqual({ origin: t.head, clone: t.head });
      t.git(t.origin, "config", "receive.denyDeletes", "false");
      t.forget();
      expect(t.go()).toMatchObject({ code: 0, out: "#7 was already merged into agent/improvements" });
      expect(t.branches()).toEqual({ origin: null, clone: t.head });
      expect(t.merged()).toBeNull();
    });

    test("a branch that moved on origin since the merge is kept, in both places", () => {
      const t = merge({ state: "MERGED" });
      t.git(t.clone, "commit", "-q", "--allow-empty", "-m", "newer");
      t.git(t.clone, "push", "-q", "origin", BRANCH);
      const newer = t.git(t.clone, "rev-parse", "HEAD");
      expect(t.go()).toMatchObject({ code: 0, out: "#7 was already merged into agent/improvements; agent/imp-5 has moved on origin since the merge, so it was kept" });
      expect(t.branches()).toEqual({ origin: newer, clone: newer });
    });

    test("a second run leaves a later job's branch in the clone alone, checked out or not", () => {
      for (const checkedOut of [true, false]) {
        const t = merge({ state: "MERGED" });
        t.git(t.clone, "push", "-q", "origin", `:refs/heads/${BRANCH}`);
        t.git(t.clone, "commit", "-q", "--allow-empty", "-m", "a later job's work");
        const newer = t.git(t.clone, "rev-parse", "HEAD");
        if (!checkedOut) t.git(t.clone, "checkout", "-q", "--detach");
        expect(t.go()).toMatchObject({ code: 0, out: "#7 was already merged into agent/improvements" });
        expect(t.branches()).toEqual({ origin: null, clone: newer });
        if (checkedOut) expect(t.git(t.clone, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);
      }
    });

    test("the run that merged keeps unpushed work in the clone, and says when it couldn't delete the branch there", () => {
      const ahead = merge();
      ahead.git(ahead.clone, "commit", "-q", "--allow-empty", "-m", "unpushed");
      const tip = ahead.git(ahead.clone, "rev-parse", "HEAD");
      expect(ahead.go().out).toBe("squash-merged #7 into agent/improvements; the clone's agent/imp-5 isn't what was merged, so it was kept");
      expect(ahead.branches()).toEqual({ origin: null, clone: tip });

      const locked = merge();
      writeFileSync(join(locked.clone, ".git", "refs", "heads", "agent", "imp-5.lock"), "");
      expect(locked.go().out).toBe("squash-merged #7 into agent/improvements; the clone's agent/imp-5 couldn't be deleted");
      expect(locked.branches()).toEqual({ origin: null, clone: locked.head });
    });

    test("a closed PR is still refused", () => {
      const t = merge({ state: "CLOSED" });
      expect(t.go().err).toContain("PR #7 is CLOSED");
      expect(t.merged()).toBeNull();
      expect(t.branches()).toEqual({ origin: t.head, clone: t.head });
    });
  });
});
