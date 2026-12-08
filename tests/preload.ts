// Loaded by bunfig.toml before any test file. PATHS (src/config.ts) is fixed at import time from AGENT_HOME, falling
// back to the live ~/.agent-workflow, so a test that reached a real path would read or write the running pipeline's
// state.json, decisions.json, pump.log and locks. Self-update runs `bun test` from the live checkout as the pump, so
// this is set unconditionally: an AGENT_HOME inherited from the environment is replaced too. Tests that spawn a
// subprocess with their own scratch AGENT_HOME keep it. tests/isolation.test.ts fails if this didn't run.
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "bw-test-"));
process.env.AGENT_HOME = home;
// The pump's Claude keep-alive reads Claude Code's login from $CLAUDE_CONFIG_DIR (src/keepalive.ts). Pointed at an empty
// scratch folder, a test that reached the real keep-alive finds no login and does nothing, rather than reading this
// machine's ~/.claude or starting `claude`. Tests inject their own credentials path and command runner.
process.env.CLAUDE_CONFIG_DIR = join(home, "claude-config");
// A hook in a preload is global: this runs once, after every test file. (process.on("exit") doesn't fire under bun test.)
afterAll(() => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // A leftover folder in the temp dir is harmless.
  }
});
