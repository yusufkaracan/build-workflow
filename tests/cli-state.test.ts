import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OLD_DIGEST_PROMPT, t3Fixture } from "./fixtures/t3-schedules-db";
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

describe("agentctl digest records that it ran (#145)", () => {
  const HOUR = 3_600_000;
  const ago = (h: number) => new Date(Date.now() - h * HOUR).toISOString();
  /** A scratch state folder, a gh that always fails, and a quota feed that isn't there. */
  function machine(state: string) {
    const home = scratch("cli-digest");
    writeFileSync(join(home, "config.json"), JSON.stringify({ grindDir: scratch("cli-digest-repos"), owners: ["o"], quota: { url: "http://127.0.0.1:1/" } }));
    writeFileSync(join(home, "state.json"), state);
    writeFileSync(join(home, "status.json"), JSON.stringify({ at: ago(0) }));
    mkdirSync(join(home, "jobs"));
    const id = "20261201-0000-implement-a-9-abcd";
    writeFileSync(join(home, "jobs", `${id}.json`), JSON.stringify({ id, mode: "implement", repo: "o/a", issue: 9, defaultBranch: "main", status: "blocked", attempt: 1, createdAt: ago(35), startedAt: ago(35), finishedAt: ago(34), summary: "needs the owner", notes: [] }));
    const bin = scratch("cli-digest-bin");
    writeFileSync(join(bin, "gh"), "#!/usr/bin/env bash\necho 'HTTP 502' >&2\nexit 1\n");
    chmodSync(join(bin, "gh"), 0o755);
    const agentctl = (...args: string[]) => {
      const p = Bun.spawnSync([process.execPath, join(REPO_ROOT, "agentctl.ts"), ...args], { env: { ...process.env, AGENT_HOME: home, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
      expect(p.exitCode).toBe(0);
      return p.stdout.toString();
    };
    return { home, agentctl, stateText: () => readFileSync(join(home, "state.json"), "utf8") };
  }

  test("overdue in status and overview --json; --hours changes nothing; a default digest covers the gap and clears it", () => {
    const { agentctl, stateText } = machine(JSON.stringify({ repos: {}, plansByDay: { kept: 1 }, digest: { lastAt: ago(48) } }));
    const kinds = () => (JSON.parse(agentctl("overview", "--json")).pipelineFaults ?? []).map((f: { kind: string }) => f.kind);
    expect(agentctl("status")).toContain("The daily digest hasn't run for 48h");
    expect(kinds()).toEqual(["digest-overdue"]);

    const before = stateText();
    expect(agentctl("digest", "--hours", "24")).toContain("## Last 24h (0 job(s) finished)");
    expect(stateText()).toBe(before);

    const started = Date.now();
    const md = agentctl("digest");
    expect(md).toContain("Covers the last 48h: there was no digest since ");
    expect(md).toContain("## Last 48h (1 job(s) finished: 0 done, 1 didn't finish)");
    expect(md).toContain("- ⛔ implement **o/a**#9: needs the owner");
    const s = JSON.parse(stateText());
    expect(s.plansByDay).toEqual({ kept: 1 });
    expect(Date.parse(s.digest.lastAt)).toBeGreaterThanOrEqual(started);

    expect(agentctl("status")).not.toContain("daily digest");
    expect(kinds()).toEqual([]);
  }, 30_000);

  test("a state.json it can't read: the digest is printed, exit 0, the failure is logged and the file left alone", () => {
    const { home, agentctl, stateText } = machine("{ damaged");
    expect(agentctl("digest")).toContain("# 🤖 Agent digest");
    expect(stateText()).toBe("{ damaged");
    expect(readFileSync(join(home, "logs", "pump.log"), "utf8")).toContain("digest: couldn't record that it ran: ");
  }, 30_000);
});

describe("agentctl tick compares T3's schedules with t3/ (#147)", () => {
  test("an old digest prompt shows in status, doctor, overview --json and digest until T3 has the repo's; no token or secret anywhere", () => {
    const t3 = t3Fixture();
    const home = scratch("cli-schedules");
    writeFileSync(join(home, "config.json"), JSON.stringify({ grindDir: scratch("cli-schedules-repos"), owners: ["o"], t3Home: t3.home, t3WorktreePrune: false, quota: { url: "http://127.0.0.1:1/" } }));
    writeFileSync(join(home, "PAUSED"), "now");
    // Everything the pass and doctor would call outside: each fails, so the pass ends paused with a failed search.
    const bin = scratch("cli-schedules-bin");
    for (const b of ["gh", "git", "claude", "systemctl"]) {
      writeFileSync(join(bin, b), "#!/usr/bin/env bash\necho 'stub' >&2\nexit 1\n");
      chmodSync(join(bin, b), 0o755);
    }
    let seen = "";
    const agentctl = (...args: string[]) => {
      const p = Bun.spawnSync([process.execPath, join(REPO_ROOT, "agentctl.ts"), ...args], { env: { ...process.env, AGENT_HOME: home, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
      seen += p.stdout.toString() + p.stderr.toString();
      return p.stdout.toString();
    };
    const surfaces = () => [agentctl("status"), agentctl("doctor"), agentctl("overview", "--json"), agentctl("digest", "--hours", "24")];

    t3.set([t3.job(), t3.digest({ prompt: OLD_DIGEST_PROMPT })]);
    agentctl("tick");
    const before = surfaces();
    for (const text of before) expect(text).toContain("T3's schedules don't match the repo: Agent digest (outdated prompt)");
    const fault = JSON.parse(before[2]!).pipelineFaults.find((f: { kind: string }) => f.kind === "t3-schedule");
    expect(Object.keys(fault).sort()).toEqual(["action", "detail", "kind", "severity", "since", "title"]);
    seen += readFileSync(join(home, "state.json"), "utf8");

    t3.set([t3.job(), t3.digest()]);
    agentctl("tick");
    for (const text of surfaces()) expect(text).not.toContain("T3's schedules");
    seen += readFileSync(join(home, "logs", "pump.log"), "utf8");
    expect(seen).not.toContain("MARKER");
    expect(seen).not.toContain("When the owner replies in this thread");
  }, 60_000);
});
