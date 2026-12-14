import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { initMachineConfig, ownedOrContributed, readConfig, readMachineConfig, searchScopes, writeOwnerSetting } from "../src/config";

const dir = () => mkdtempSync(join(tmpdir(), "machine-config-test-"));
const write = (value: unknown) => {
  const file = join(dir(), "config.json");
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
};

describe("the repo's config.json", () => {
  test("names no account, repo or folder, so anyone can run a clone of it", () => {
    const cfg = readConfig(undefined, null, null);
    expect(cfg.grindDir).toBe("");
    expect(cfg.owners).toEqual([]);
    expect(cfg.exclude).toEqual([]);
    expect(cfg.contributorRepos).toEqual([]);
    expect(readFileSync(join(import.meta.dir, "..", "config.json"), "utf8")).not.toMatch(/grindDir|owners|exclude|contributorRepos|~\//);
  });
});

describe("this machine's config", () => {
  test("sets the repos folder, the owners and the excluded repos", () => {
    const cfg = readConfig(undefined, null, write({ grindDir: "~/code", owners: ["alice", "alice-org"], exclude: ["alice/private"] }));
    expect(cfg.grindDir).toBe(join(homedir(), "code"));
    expect(cfg.owners).toEqual(["alice", "alice-org"]);
    expect(cfg.exclude).toEqual(["alice/private"]);
  });

  test("can put repos of another account that the owner contributes to in scope, and search only those", () => {
    const cfg = readConfig(undefined, null, write({ owners: ["alice"], contributorRepos: ["team/moot", "Alice/own", "TEAM/Moot"] }));
    expect(cfg.contributorRepos).toEqual(["team/moot", "Alice/own", "TEAM/Moot"]);
    expect(ownedOrContributed(cfg, "alice/anything")).toBe(true);
    expect(ownedOrContributed(cfg, "Team/MOOT")).toBe(true);
    expect(ownedOrContributed(cfg, "team/other")).toBe(false);
    // alice's own repo is already covered by her account's search; the duplicate slug is searched once.
    expect(searchScopes(cfg)).toEqual(["alice", "team/moot"]);
    expect(searchScopes({ owners: ["alice"] } as typeof cfg)).toEqual(["alice"]);
    expect(() => readConfig(undefined, null, write({ contributorRepos: "team/moot" }))).toThrow(/"contributorRepos" must be a list/);
    expect(() => readConfig(undefined, null, write({ contributorRepos: ["moot"] }))).toThrow(/owner\/repo slugs, not "moot"/);
  });

  test("can say where T3 Code keeps its state; the repo's config.json leaves it to the ~/.t3 default", () => {
    expect(readConfig(undefined, null, null).t3Home).toBeUndefined();
    expect(readConfig(undefined, null, write({ t3Home: "~/t3-data" })).t3Home).toBe(join(homedir(), "t3-data"));
  });

  test("can put the pipeline's own repo in scope; the repo's config.json leaves it out", () => {
    expect(readConfig(undefined, null, null).includeSelf).toBeFalsy();
    expect(readConfig(undefined, null, write({ includeSelf: true })).includeSelf).toBe(true);
    expect(readConfig(undefined, null, null).selfUpdate).toBeFalsy();
    expect(readConfig(undefined, null, write({ selfUpdate: true })).selfUpdate).toBe(true);
  });

  test("can turn the pump's T3 worktree prune off; the repo's config.json leaves it on (unset)", () => {
    expect(readConfig(undefined, null, null).t3WorktreePrune).toBeUndefined();
    expect(readConfig(undefined, null, write({ t3WorktreePrune: false })).t3WorktreePrune).toBe(false);
  });

  test("can turn the Claude sign-in hold off; the repo's config.json leaves it on (unset)", () => {
    expect(readConfig(undefined, null, null).claudeLoginHold).toBeUndefined();
    expect(readConfig(undefined, null, write({ claudeLoginHold: false })).claudeLoginHold).toBe(false);
    expect(() => readConfig(undefined, null, write({ claudeLoginHold: "no" }))).toThrow(/"claudeLoginHold" must be true or false/);
  });

  test("can turn the T3 schedule check off; the repo's config.json leaves it on (unset)", () => {
    expect(readConfig(undefined, null, null).t3ScheduleCheck).toBeUndefined();
    expect(readConfig(undefined, null, write({ t3ScheduleCheck: false })).t3ScheduleCheck).toBe(false);
    expect(() => readConfig(undefined, null, write({ t3ScheduleCheck: "no" }))).toThrow(/"t3ScheduleCheck" must be true or false/);
  });

  test("overrides any config.json value, one level deep, under the owner's settings", () => {
    const base = readConfig(undefined, null, null);
    const machine = write({ maxWorkers: 2, quota: { url: "http://127.0.0.1:1/quotas" }, stackBranch: "bot/stack" });
    const cfg = readConfig(undefined, null, machine);
    expect(cfg.maxWorkers).toBe(2);
    expect(cfg.stackBranch).toBe("bot/stack");
    expect(cfg.quota).toEqual({ ...base.quota, url: "http://127.0.0.1:1/quotas" });
    const settings = join(dir(), "settings.json");
    writeOwnerSetting("maxWorkers", 7, settings);
    expect(readConfig(undefined, settings, machine).maxWorkers).toBe(7);
  });

  test("is optional, but a broken one is an error rather than a silent return to the defaults", () => {
    expect(readMachineConfig(join(dir(), "missing.json"))).toEqual({});
    expect(() => readConfig(undefined, null, write("{ not json"))).toThrow(/isn't valid JSON/);
    expect(() => readConfig(undefined, null, write([]))).toThrow(/JSON object/);
    expect(() => readConfig(undefined, null, write({ owners: "alice" }))).toThrow(/"owners" must be a list/);
    expect(() => readConfig(undefined, null, write({ exclude: [1] }))).toThrow(/"exclude" must be a list/);
    expect(() => readConfig(undefined, null, write({ grindDir: 5 }))).toThrow(/"grindDir"/);
    expect(() => readConfig(undefined, null, write({ t3Home: false }))).toThrow(/"t3Home" must be a folder path/);
    expect(() => readConfig(undefined, null, write({ includeSelf: "yes" }))).toThrow(/"includeSelf" must be true or false/);
    expect(() => readConfig(undefined, null, write({ selfUpdate: 1 }))).toThrow(/"selfUpdate" must be true or false/);
    expect(() => readConfig(undefined, null, write({ t3WorktreePrune: "no" }))).toThrow(/"t3WorktreePrune" must be true or false/);
    expect(() => readConfig(undefined, null, write({ t3WorktreePrune: 0 }))).toThrow(/"t3WorktreePrune" must be true or false/);
  });
});

describe("agentctl init", () => {
  const login = () => "alice";

  test("writes the folder, the gh account as the owner and an empty exclude list", () => {
    const file = join(dir(), "config.json");
    const repos = dir();
    expect(initMachineConfig(repos, file, login)).toEqual({ grindDir: repos, owners: ["alice"], exclude: [] });
    expect(readConfig(undefined, null, file)).toMatchObject({ grindDir: repos, owners: ["alice"], exclude: [] });
  });

  test("keeps what the file already says, and a new folder replaces only grindDir", () => {
    const repos = dir();
    const file = write({ grindDir: "/old", owners: ["bob", "bob-org"], exclude: ["bob/x"], maxWorkers: 2 });
    const never = () => {
      throw new Error("gh must not be asked when owners is set");
    };
    expect(initMachineConfig(undefined, file, never)).toEqual({ grindDir: "/old", owners: ["bob", "bob-org"], exclude: ["bob/x"], maxWorkers: 2 });
    expect(initMachineConfig(repos, file, never)).toEqual({ grindDir: repos, owners: ["bob", "bob-org"], exclude: ["bob/x"], maxWorkers: 2 });
  });

  test("keeps a ~ path as typed", () => {
    expect(initMachineConfig("~", join(dir(), "config.json"), login).grindDir).toBe("~");
  });

  test("needs a folder the first time, and one that exists", () => {
    const file = join(dir(), "config.json");
    expect(() => initMachineConfig(undefined, file, login)).toThrow(/agentctl init <folder>/);
    expect(() => initMachineConfig(join(dir(), "nope"), file, login)).toThrow(/is not a folder/);
    expect(() => readFileSync(file)).toThrow();
  });
});
