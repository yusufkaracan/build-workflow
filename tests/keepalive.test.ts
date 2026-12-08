import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATHS } from "../src/config";
import {
  claudeCredentialsPath, realKeepAliveIO, claudeKeepAliveTick, KEEPALIVE_CMD, KEEPALIVE_INTERVAL_MS, KEEPALIVE_MODEL, KEEPALIVE_PROMPT, KEEPALIVE_TIMEOUT_MS,
  keepAliveTriedRecently, readClaudeExpiresAt, type KeepAliveIO,
} from "../src/keepalive";
import type { Result } from "../src/sh";
import type { State } from "../src/store";

// Every test uses a fake credentials file with a fake expiresAt and a fake command runner: no test reads ~/.claude or
// starts a real `claude`.
const NOW = Date.parse("2026-12-08T19:00:00Z");
const MIN = 60_000;
const H = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

type Fake = {
  io: KeepAliveIO;
  state: Partial<State>;
  runs: { cmd: string[]; cwd: string; timeoutMs: number }[];
  logs: string[];
  creds: string;
  setNow: (ms: number) => void;
};

/** A fake credentials file whose token expires `expiresIn` from NOW, or `body` verbatim; null writes no file. */
function setup(o: {
  expiresIn?: number | null;
  body?: string;
  cfg?: { claudeKeepAlive?: boolean };
  paused?: boolean;
  active?: number;
  state?: Partial<State>;
  /** What the fake `claude` does: its result, and the expiry it leaves in the file (undefined: unchanged). */
  claude?: { result?: Result; newExpiresIn?: number; throws?: string };
} = {}): Fake {
  const dir = mkdtempSync(join(tmpdir(), "keepalive-test-"));
  const creds = join(dir, ".credentials.json");
  const write = (expiresAt: number) =>
    writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-FAKE", refreshToken: "sk-ant-ort01-FAKE", expiresAt, scopes: [] } }));
  if (o.body !== undefined) writeFileSync(creds, o.body);
  else if (o.expiresIn !== null) write(NOW + (o.expiresIn ?? 20 * MIN));
  let now = NOW;
  const f: Fake = {
    state: structuredClone(o.state ?? {}),
    runs: [],
    logs: [],
    creds,
    setNow: (ms) => void (now = ms),
    io: undefined as unknown as KeepAliveIO,
  };
  f.io = {
    loadConfig: () => o.cfg ?? {},
    paused: () => !!o.paused,
    activeJobs: () => o.active ?? 0,
    loadState: () => structuredClone(f.state),
    updateState: (mutate) => mutate(f.state as State),
    credentialsPath: creds,
    runClaude: (cmd, opts) => {
      f.runs.push({ cmd, ...opts });
      if (o.claude?.throws) throw new Error(o.claude.throws);
      if (o.claude?.newExpiresIn !== undefined) write(now + o.claude.newExpiresIn);
      return o.claude?.result ?? { code: 0, stdout: "OK\n", stderr: "" };
    },
    log: (m) => void f.logs.push(m),
    now: () => now,
  };
  return f;
}

describe("the Claude keep-alive command", () => {
  test("is one fixed, non-interactive call on the cheapest model, with no tools, MCP servers, slash commands or saved session", () => {
    expect(KEEPALIVE_MODEL).toBe("haiku");
    expect(KEEPALIVE_CMD).toEqual([
      "claude", "-p", KEEPALIVE_PROMPT, "--model", "haiku", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
    ]);
    expect(KEEPALIVE_TIMEOUT_MS).toBe(60_000);
    expect(KEEPALIVE_INTERVAL_MS).toBe(H);
  });

  test("reads the login from $CLAUDE_CONFIG_DIR, else ~/.claude", () => {
    expect(claudeCredentialsPath({ CLAUDE_CONFIG_DIR: "/x/cfg" })).toBe("/x/cfg/.credentials.json");
    expect(claudeCredentialsPath({})).toEndWith("/.claude/.credentials.json");
  });
});

describe("readClaudeExpiresAt", () => {
  test("reads only claudeAiOauth.expiresAt; null for a missing file, bad JSON, or no numeric expiry", () => {
    const f = setup({ expiresIn: 20 * MIN });
    expect(readClaudeExpiresAt(f.creds)).toBe(NOW + 20 * MIN);
    expect(readClaudeExpiresAt(join(tmpdir(), "no-such-dir-keepalive", ".credentials.json"))).toBeNull();
    expect(readClaudeExpiresAt(setup({ body: "{not json" }).creds)).toBeNull();
    expect(readClaudeExpiresAt(setup({ body: JSON.stringify({ claudeAiOauth: { accessToken: "x" } }) }).creds)).toBeNull();
    expect(readClaudeExpiresAt(setup({ body: JSON.stringify({ claudeAiOauth: { expiresAt: "soon" } }) }).creds)).toBeNull();
    expect(readClaudeExpiresAt(setup({ body: JSON.stringify({ primaryApiKey: "x" }) }).creds)).toBeNull();
  });
});

describe("claudeKeepAliveTick", () => {
  test("token expiring in 20 minutes, no active job, not paused: runs the command exactly once, in the temp dir, and records it", () => {
    const f = setup({ expiresIn: 20 * MIN, claude: { newExpiresIn: 8 * H } });
    const rec = claudeKeepAliveTick(f.io);
    expect(f.runs).toEqual([{ cmd: [...KEEPALIVE_CMD], cwd: tmpdir(), timeoutMs: KEEPALIVE_TIMEOUT_MS }]);
    expect(rec).toEqual({ lastTryAt: iso(NOW), outcome: "refreshed", expiresAtBefore: iso(NOW + 20 * MIN), expiresAt: iso(NOW + 8 * H) });
    expect(f.state.claudeKeepAlive).toEqual(rec!);
    expect(f.logs).toEqual(["claude keep-alive: login expires 2026-12-08 19:20 UTC; ran Claude Code once: refreshed, now expires 2026-12-09 03:00 UTC"]);
  });

  test("a second tick within the hour doesn't run it again, whatever the first did; an hour later it may", () => {
    // Claude Code didn't think the token needed refreshing yet: the expiry stays 20 minutes out.
    const f = setup({ expiresIn: 20 * MIN });
    expect(claudeKeepAliveTick(f.io)?.outcome).toBe("unchanged");
    expect(f.logs.at(-1)).toBe("claude keep-alive: login expires 2026-12-08 19:20 UTC; ran Claude Code once: expiry unchanged");
    f.setNow(NOW + 30 * MIN);
    expect(claudeKeepAliveTick(f.io)).toBeNull();
    f.setNow(NOW + H - 1);
    expect(claudeKeepAliveTick(f.io)).toBeNull();
    expect(f.runs).toHaveLength(1);
    // An hour after the first try: the token has now expired, and the next try runs.
    f.setNow(NOW + H);
    expect(claudeKeepAliveTick(f.io)).toMatchObject({ lastTryAt: iso(NOW + H) });
    expect(f.runs).toHaveLength(2);
    expect(f.logs.at(-1)).toStartWith("claude keep-alive: login expired 2026-12-08 19:20 UTC;");
  });

  test("an already-expired token is due too", () => {
    const f = setup({ expiresIn: -3 * H, claude: { newExpiresIn: 8 * H } });
    expect(claudeKeepAliveTick(f.io)?.outcome).toBe("refreshed");
    expect(f.runs).toHaveLength(1);
  });

  const skips: [string, Parameters<typeof setup>[0]][] = [
    ["the token expires in 3 hours", { expiresIn: 3 * H }],
    ["the token expires in 31 minutes", { expiresIn: 31 * MIN }],
    ["a job is active", { active: 1 }],
    ["the pipeline is paused", { paused: true }],
    ['"claudeKeepAlive": false', { cfg: { claudeKeepAlive: false } }],
    ["there is no credentials file", { expiresIn: null }],
    ["the credentials file has no expiresAt (a Keychain login, an API key)", { body: JSON.stringify({ claudeAiOauth: {} }) }],
    ["the credentials file isn't JSON", { body: "garbage" }],
    ["the last try was 59 minutes ago", { state: { claudeKeepAlive: { lastTryAt: iso(NOW - 59 * MIN), outcome: "failed" } } }],
  ];
  for (const [why, o] of skips)
    test(`doesn't run when ${why}, and records nothing`, () => {
      const f = setup(o);
      const before = structuredClone(f.state);
      expect(claudeKeepAliveTick(f.io)).toBeNull();
      expect(f.runs).toEqual([]);
      expect(f.state).toEqual(before);
      expect(f.logs).toEqual([]);
    });

  test("runs at 30 minutes exactly, and after a try 60 minutes or more ago, or one with an unreadable date", () => {
    expect(claudeKeepAliveTick(setup({ expiresIn: 30 * MIN }).io)).not.toBeNull();
    expect(claudeKeepAliveTick(setup({ state: { claudeKeepAlive: { lastTryAt: iso(NOW - H) } } }).io)).not.toBeNull();
    expect(claudeKeepAliveTick(setup({ state: { claudeKeepAlive: { lastTryAt: "garbage" } } }).io)).not.toBeNull();
    expect(keepAliveTriedRecently(undefined, NOW)).toBe(false);
  });

  test("with less than the call's timeout left in the tick, it waits for the next tick and records nothing", () => {
    const f = setup();
    expect(claudeKeepAliveTick(f.io, NOW + KEEPALIVE_TIMEOUT_MS - 1)).toBeNull();
    expect(f.runs).toEqual([]);
    expect(f.state.claudeKeepAlive).toBeUndefined();
    expect(f.logs).toEqual(["claude keep-alive: due, but this tick has too little time left; the next tick tries"]);
    expect(claudeKeepAliveTick(f.io, NOW + KEEPALIVE_TIMEOUT_MS)?.outcome).toBe("unchanged");
  });

  test("a failing call is logged and recorded with its exit and first error line, credentials redacted", () => {
    const f = setup({ claude: { result: { code: 1, stdout: "", stderr: "\nInvalid API key · Please run /login token=sk-ant-oat01-LEAKED\nmore\n" } } });
    const rec = claudeKeepAliveTick(f.io);
    expect(rec).toMatchObject({ outcome: "failed", exit: 1, lastTryAt: iso(NOW) });
    expect(rec!.error).toStartWith("Invalid API key · Please run /login");
    expect(JSON.stringify(f.state)).not.toContain("LEAKED");
    expect(f.logs.join("\n")).not.toContain("LEAKED");
    expect(f.logs[0]).toStartWith("claude keep-alive failed (login expires 2026-12-08 19:20 UTC): exit 1: Invalid API key");
  });

  test("a timed-out call (exit 124) is logged and recorded as such", () => {
    const f = setup({ claude: { result: { code: 124, stdout: "", stderr: "" } } });
    const rec = claudeKeepAliveTick(f.io);
    expect(rec).toMatchObject({ outcome: "failed", exit: 124 });
    expect(rec!.error).toBeUndefined();
    expect(f.state.claudeKeepAlive).toEqual(rec!);
    expect(f.logs).toEqual(["claude keep-alive failed (login expires 2026-12-08 19:20 UTC): exit 124 (timed out)"]);
  });

  test("a runner that throws (no `claude` on PATH) is recorded as failed, and the try still counts for the hour", () => {
    const f = setup({ claude: { throws: "Executable not found in $PATH: \"claude\"" } });
    expect(claudeKeepAliveTick(f.io)).toMatchObject({ outcome: "failed", exit: -1, error: 'Executable not found in $PATH: "claude"' });
    f.setNow(NOW + 10 * MIN);
    expect(claudeKeepAliveTick(f.io)).toBeNull();
    expect(f.runs).toHaveLength(1);
  });

  test("never throws: a config or state that can't be read is logged, and nothing runs", () => {
    const f = setup();
    expect(claudeKeepAliveTick({ ...f.io, loadConfig: () => { throw new Error("config.json isn't valid JSON"); } })).toBeNull();
    expect(claudeKeepAliveTick({ ...f.io, loadState: () => { throw new Error("state.json is locked"); } })).toBeNull();
    expect(f.runs).toEqual([]);
    expect(f.logs).toEqual(["claude keep-alive failed: config.json isn't valid JSON", "claude keep-alive failed: state.json is locked"]);
  });

  test("marks the try before running, so a tick killed mid-call isn't retried every tick", () => {
    const f = setup();
    let seen: unknown;
    f.io.runClaude = () => {
      seen = structuredClone(f.state.claudeKeepAlive);
      return { code: 0, stdout: "", stderr: "" };
    };
    claudeKeepAliveTick(f.io);
    expect(seen).toEqual({ lastTryAt: iso(NOW) });
  });

  test("the real state access refuses an unreadable state.json, so the try's marker can't replace it with an empty state", () => {
    const had = existsSync(PATHS.state) ? readFileSync(PATHS.state, "utf8") : null;
    writeFileSync(PATHS.state, "{damaged");
    try {
      const io = realKeepAliveIO();
      expect(() => io.loadState()).toThrow();
      expect(() => io.updateState((s) => void (s.claudeKeepAlive = { lastTryAt: iso(NOW) }))).toThrow();
      expect(readFileSync(PATHS.state, "utf8")).toBe("{damaged");
      // And so the tick stands down, logged, before anything runs.
      const f = setup();
      expect(claudeKeepAliveTick({ ...f.io, loadState: io.loadState })).toBeNull();
      expect(f.runs).toEqual([]);
      expect(f.logs[0]).toStartWith("claude keep-alive failed: ");
    } finally {
      if (had === null) rmSync(PATHS.state, { force: true });
      else writeFileSync(PATHS.state, had);
    }
  });

  test("job records that can't all be read make it stand down, logged: an unreadable one could be a running worker's", () => {
    const bad = join(PATHS.jobs, "20261208-0000-task-keepalive-1-zzzz.json");
    mkdirSync(PATHS.jobs, { recursive: true });
    writeFileSync(bad, "{not json");
    try {
      expect(() => realKeepAliveIO().activeJobs()).toThrow(/isn't valid JSON/);
      const f = setup();
      expect(claudeKeepAliveTick({ ...f.io, activeJobs: realKeepAliveIO().activeJobs })).toBeNull();
      expect(f.runs).toEqual([]);
      expect(f.state.claudeKeepAlive).toBeUndefined();
      expect(f.logs[0]).toMatch(/^claude keep-alive failed: job record 20261208-0000-task-keepalive-1-zzzz\.json isn't valid JSON/);
    } finally {
      rmSync(bad, { force: true });
    }
  });

  test("never stores or logs the tokens", () => {
    const f = setup({ claude: { newExpiresIn: 8 * H } });
    claudeKeepAliveTick(f.io);
    expect(JSON.stringify(f.state)).not.toContain("FAKE");
    expect(f.logs.join("\n")).not.toContain("FAKE");
  });
});
