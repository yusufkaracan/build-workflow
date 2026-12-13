import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";
import { LABELS, LABELS_VERSION } from "../src/github";

// The CLI commands that change state.json through a slow step (a repo scan, `gh` or git calls) must keep what other
// writers save during that step. Here every `gh` call itself makes a locked write, so a command that wrote back its
// whole stale copy would erase it.
const scratch = (name: string) => mkdtempSync(join(tmpdir(), `${name}-`));

function setup() {
  const home = scratch("cli-state");
  const grind = scratch("cli-state-repos");
  const repo = join(grind, "r1");
  mkdirSync(repo);
  Bun.spawnSync(["git", "init", "-q", repo]);
  Bun.spawnSync(["git", "-C", repo, "remote", "add", "origin", "https://github.com/o/r1.git"]);
  writeFileSync(join(home, "config.json"), JSON.stringify({ grindDir: grind, owners: ["o"] }));
  writeFileSync(join(home, "state.json"), JSON.stringify({ repos: { "o/other": { cooldownUntil: "kept" } }, plansByDay: {} }));
  const bin = scratch("cli-state-bin");
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\nexec "${process.execPath}" "${join(REPO_ROOT, "tests", "fixtures", "locked-writer-gh.ts")}" "$@"\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const agentctl = (...args: string[]) => {
    const p = Bun.spawnSync([process.execPath, join(REPO_ROOT, "agentctl.ts"), ...args], {
      env: { ...process.env, AGENT_HOME: home, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(`agentctl ${args.join(" ")} exited ${p.exitCode}: ${p.stderr.toString()}`);
    return p.stdout.toString();
  };
  const state = () => JSON.parse(readFileSync(join(home, "state.json"), "utf8"));
  return { agentctl, state };
}

describe("CLI commands that change state.json", () => {
  test("repos --refresh keeps a locked write made during its repo scan", () => {
    const { agentctl, state } = setup();
    expect(agentctl("repos", "--refresh")).toContain("✓ o/r1");
    const s = state();
    expect(s.plansByDay.gh).toBe(1); // the write made during `gh repo view`
    expect(s.repos).toEqual({ "o/other": { cooldownUntil: "kept" }, "o/r1": { lastPlanIssue: 1 } });
    expect(s.repoCache.repos.map((r: { slug: string }) => r.slug)).toEqual(["o/r1"]); // the command's own change
    // Stamped when the scan started, before its `gh` call, so a scan that started later wins over this one.
    expect(Date.parse(s.repoCache.at)).toBeLessThanOrEqual(s.plansByDay.ghFirstCallMs);
  });
  test("labels merges labelsVersion into the repo entry its `gh` calls changed meanwhile", () => {
    const { agentctl, state } = setup();
    agentctl("repos", "--refresh");
    expect(agentctl("labels", "--all")).toContain("labels ok: o/r1");
    const calls = 1 + Object.keys(LABELS).length;
    const s = state();
    expect(s.plansByDay.gh).toBe(calls);
    expect(s.repos["o/r1"]).toEqual({ lastPlanIssue: calls, labelsVersion: LABELS_VERSION });
    expect(s.repos["o/other"]).toEqual({ cooldownUntil: "kept" });
  });
  test("labels with a failing gh says which repo failed, exits non-zero and records no labelsVersion", () => {
    const home = scratch("cli-labels");
    writeFileSync(join(home, "config.json"), JSON.stringify({ grindDir: scratch("cli-labels-repos"), owners: ["o"] }));
    writeFileSync(join(home, "state.json"), JSON.stringify({ repos: { "o/r": { lastPlanIssue: 3 } }, plansByDay: {} }));
    const bin = scratch("cli-labels-bin");
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\necho "HTTP 403: You have exceeded a secondary rate limit." >&2\nexit 1\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const p = Bun.spawnSync([process.execPath, join(REPO_ROOT, "agentctl.ts"), "labels", "o/r"], {
      env: { ...process.env, AGENT_HOME: home, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
    });
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toContain(`labels failed: o/r: ${Object.keys(LABELS)[0]}: HTTP 403: You have exceeded a secondary rate limit.`);
    expect(p.stdout.toString()).not.toContain("labels ok");
    expect(JSON.parse(readFileSync(join(home, "state.json"), "utf8")).repos["o/r"]).toEqual({ lastPlanIssue: 3 });
  });
  test("agentctl.ts saves state only through the locked helpers", () => {
    const lines = readFileSync(join(REPO_ROOT, "agentctl.ts"), "utf8").split("\n").filter((l) => l.includes("saveState("));
    expect(lines).toEqual([]);
  });
});

describe("agentctl tick", () => {
  test("a tick whose config can't be loaded exits non-zero, launches nothing, and still records its pass and the failure (#122)", () => {
    const home = scratch("cli-tick");
    // No repos folder is set, so loadConfig throws. The T3 worktree prune is off: it must not look at this machine's T3.
    writeFileSync(join(home, "config.json"), JSON.stringify({ owners: ["o"], t3WorktreePrune: false, t3Home: scratch("cli-tick-t3") }));
    const before = Date.now();
    const p = Bun.spawnSync([process.execPath, join(REPO_ROOT, "agentctl.ts"), "tick"], { env: { ...process.env, AGENT_HOME: home }, stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).not.toBe(0);
    const s = JSON.parse(readFileSync(join(home, "state.json"), "utf8"));
    expect(Date.parse(s.lastPassAt)).toBeGreaterThanOrEqual(before);
    expect(s.tickFailure).toMatchObject({ count: 1, error: expect.stringContaining("no repos folder is set") });
    expect(readdirSync(join(home, "jobs"))).toEqual([]);
  });
});
