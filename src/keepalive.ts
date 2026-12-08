// The pump's Claude keep-alive (#112). The quota dashboard reads Claude's usage with the OAuth access token Claude Code
// keeps in ~/.claude/.credentials.json, and never refreshes it: only Claude Code does, when a session runs. The token
// lasts 8 hours, so after 8 idle hours the dashboard's reading goes stale, the pump calls the quota unknown, plans
// nothing, starts no Claude session, and nothing refreshes the token. To break that loop, once per tick, when the
// token is about to expire and no job is active, the pump has Claude Code itself refresh it with one tiny call.
//
// The token is never refreshed here (no token endpoint, no writes to the credentials file, no copy of it elsewhere):
// refresh tokens may rotate, and a refresh outside Claude Code could sign out every Claude session on this machine.
// Only `claudeAiOauth.expiresAt` is read from the file; the tokens are never logged, stored or printed.
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PATHS, readConfig, type Config } from "./config";
import { firstErrorLine, tickErrorText } from "./faults";
import { log, run, type Result } from "./sh";
import { ACTIVE, listJobsStrict, loadState, updateState, type State } from "./store";

/** A try is due when the access token expires within this long, or already has. */
export const KEEPALIVE_LEAD_MS = 30 * 60_000;
/** At most one try this often, whatever it did. */
export const KEEPALIVE_INTERVAL_MS = 60 * 60_000;
/** The Claude Code call is stopped after this long. */
export const KEEPALIVE_TIMEOUT_MS = 60_000;
/** The cheapest model, by Claude Code's alias. Fixed here: never from an issue, config or file. */
export const KEEPALIVE_MODEL = "haiku";
/** Fixed here: never from an issue, config or file. */
export const KEEPALIVE_PROMPT = "Reply with the single word OK.";
/**
 * One non-interactive turn: no tools, no MCP servers, no slash commands or skills, nothing saved as a session. It runs
 * in the temp folder, so no project's CLAUDE.md is picked up. Its output is discarded.
 */
export const KEEPALIVE_CMD: readonly string[] = [
  "claude", "-p", KEEPALIVE_PROMPT, "--model", KEEPALIVE_MODEL, "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
];

/**
 * - refreshed: the call exited 0 and the token now expires later than before.
 * - unchanged: it exited 0 but the expiry didn't move (Claude Code didn't think the token needed a refresh yet). The
 *   next try, an hour later, finds it closer to or past its expiry.
 * - failed: it exited non-zero or timed out (exit 124).
 */
export type KeepAliveOutcome = "refreshed" | "unchanged" | "failed";

export type KeepAliveState = {
  /** When the last try started; the next is allowed KEEPALIVE_INTERVAL_MS later. */
  lastTryAt?: string;
  outcome?: KeepAliveOutcome;
  /** The token's expiry before the last try, and after it (absent when the file couldn't be read then). */
  expiresAtBefore?: string;
  expiresAt?: string;
  /** A failed try's exit code (124: timed out). */
  exit?: number;
  /** A failed try's first line of stderr, credentials redacted, URLs stripped, capped. */
  error?: string;
};

/** Where Claude Code keeps its login on Linux: $CLAUDE_CONFIG_DIR/.credentials.json, else ~/.claude/.credentials.json. */
export function claudeCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json");
}

/**
 * The access token's expiry (ms since the epoch) from Claude Code's credentials file, or null when the file is missing,
 * unreadable, or has no numeric `claudeAiOauth.expiresAt` (a macOS Keychain login, an API key). Reads nothing else.
 */
export function readClaudeExpiresAt(path: string): number | null {
  try {
    if (!existsSync(path)) return null;
    const at = JSON.parse(readFileSync(path, "utf8"))?.claudeAiOauth?.expiresAt;
    return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
  } catch {
    return null;
  }
}

/** Whether the last try is under KEEPALIVE_INTERVAL_MS old. An unreadable date doesn't count as recent. */
export function keepAliveTriedRecently(last: KeepAliveState | undefined, now: number): boolean {
  const at = Date.parse(last?.lastTryAt ?? "");
  return Number.isFinite(at) && now - at < KEEPALIVE_INTERVAL_MS;
}

/** What the keep-alive talks to. Tests swap every one of these out, so no test reads ~/.claude or starts `claude`. */
export type KeepAliveIO = {
  loadConfig: () => Pick<Config, "claudeKeepAlive">;
  paused: () => boolean;
  /** How many jobs are launched or running. Throws when the job records can't all be read. */
  activeJobs: () => number;
  loadState: () => Pick<State, "claudeKeepAlive">;
  /** The only way the keep-alive writes state: through store.updateState. */
  updateState: (mutate: (s: State) => void) => unknown;
  credentialsPath: string;
  runClaude: (cmd: string[], opts: { cwd: string; timeoutMs: number }) => Result;
  log: (msg: string) => void;
  now: () => number;
};

export const realKeepAliveIO = (): KeepAliveIO => ({
  // Not loadConfig: the keep-alive needs no repos folder or GitHub login, only the one key it reads.
  loadConfig: () => readConfig(),
  paused: () => existsSync(PATHS.paused),
  // The strict reader: a job record that can't be read could be a running worker's, so the keep-alive stands down
  // (logged) rather than count it as no job.
  activeJobs: () => listJobsStrict().filter((j) => ACTIVE.includes(j.status)).length,
  // Strict: the keep-alive is optional, so an unreadable state.json makes it stand down (logged) rather than be
  // replaced with an empty state by the try's marker.
  loadState: () => loadState(true),
  updateState: (mutate) => updateState(mutate, { refuseUnreadable: true }),
  credentialsPath: claudeCredentialsPath(),
  runClaude: (cmd, opts) => run(cmd, opts),
  log,
  now: () => Date.now(),
});

const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const iso = (ms: number | null) => (ms === null ? undefined : new Date(ms).toISOString());

/**
 * The tick's Claude keep-alive, after its passes. Does nothing when `claudeKeepAlive` is false, while paused, when the
 * last try is under an hour old, when the credentials file is missing or has no expiry, when the token expires more
 * than 30 minutes from now, while any job is active (its worker's session refreshes the token), or when the tick has
 * less than the call's timeout left before `tickDeadline`. Otherwise marks the try (so a crash isn't retried every
 * tick), runs KEEPALIVE_CMD once, and records the outcome and the new expiry. Never throws: a failure is logged, and
 * recorded when it can be. Returns the recorded try, if any.
 */
export function claudeKeepAliveTick(io: KeepAliveIO = realKeepAliveIO(), tickDeadline?: number): KeepAliveState | null {
  try {
    if (io.loadConfig().claudeKeepAlive === false) return null;
    if (io.paused()) return null;
    const now = io.now();
    if (keepAliveTriedRecently(io.loadState().claudeKeepAlive, now)) return null;
    const before = readClaudeExpiresAt(io.credentialsPath);
    if (before === null || before - now > KEEPALIVE_LEAD_MS) return null;
    if (io.activeJobs() > 0) return null;
    if (tickDeadline !== undefined && tickDeadline - now < KEEPALIVE_TIMEOUT_MS) {
      io.log("claude keep-alive: due, but this tick has too little time left; the next tick tries");
      return null;
    }
    const lastTryAt = new Date(now).toISOString();
    io.updateState((s) => void (s.claudeKeepAlive = { lastTryAt }));
    let rec: KeepAliveState;
    try {
      const r = io.runClaude([...KEEPALIVE_CMD], { cwd: tmpdir(), timeoutMs: KEEPALIVE_TIMEOUT_MS });
      const after = readClaudeExpiresAt(io.credentialsPath);
      rec = { lastTryAt, expiresAtBefore: iso(before), expiresAt: iso(after) };
      if (r.code !== 0) {
        Object.assign(rec, { outcome: "failed", exit: r.code });
        const error = firstErrorLine(r.stderr);
        if (error) rec.error = error;
      }
      else rec.outcome = after !== null && after > before ? "refreshed" : "unchanged";
    } catch (e) {
      rec = { lastTryAt, expiresAtBefore: iso(before), outcome: "failed", exit: -1, error: tickErrorText(e) };
    }
    const was = before <= now ? `expired ${utc(before)}` : `expires ${utc(before)}`;
    io.log(
      rec.outcome === "failed"
        ? `claude keep-alive failed (login ${was}): exit ${rec.exit}${rec.exit === 124 ? " (timed out)" : ""}${rec.error ? `: ${rec.error}` : ""}`
        : `claude keep-alive: login ${was}; ran Claude Code once: ${rec.outcome === "refreshed" ? `refreshed, now expires ${utc(Date.parse(rec.expiresAt!))}` : "expiry unchanged"}`,
    );
    io.updateState((s) => void (s.claudeKeepAlive = rec));
    return rec;
  } catch (e) {
    io.log(`claude keep-alive failed: ${tickErrorText(e)}`);
    return null;
  }
}
