import { describe, expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { AGENT_HOME, PATHS } from "../src/config";
import { claudeCredentialsPath } from "../src/keepalive";

// The suite must never run on the live state folder (tests/preload.ts, loaded by bunfig.toml, points it at a scratch one).
const HINT = "tests aren't on a scratch state folder: run `bun test` from the repo root, where bunfig.toml preloads tests/preload.ts";
const under = (p: string, dir: string) => resolve(p).startsWith(resolve(dir) + sep);

describe("test isolation", () => {
  test("AGENT_HOME is a scratch folder under the temp dir", () => {
    expect(under(AGENT_HOME, tmpdir()), `${HINT} (AGENT_HOME is ${AGENT_HOME})`).toBe(true);
  });

  test("no state path resolves into the live ~/.agent-workflow", () => {
    const live = join(homedir(), ".agent-workflow");
    for (const [name, p] of Object.entries({ state: PATHS.state, logs: PATHS.logs, jobs: PATHS.jobs, machineConfig: PATHS.machineConfig })) {
      expect(under(p, live) || resolve(p) === resolve(live), `${HINT} (PATHS.${name} is ${p})`).toBe(false);
    }
  });

  test("the Claude keep-alive's credentials path is a scratch one, never this machine's ~/.claude (#112)", () => {
    expect(under(claudeCredentialsPath(), tmpdir()), `${HINT} (the credentials path is ${claudeCredentialsPath()})`).toBe(true);
  });
});
