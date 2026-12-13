// When this machine's Claude sign-in ends, read from `claude auth status`. The sign-in has a fixed end date that only a
// new `claude auth login` moves, and once it has passed no Claude worker can run: each launch would stall and use up an
// attempt. So the pump reads it once per pass, holds launches while it has ended, and records it for the `claude-login`
// fault (src/faults.ts). Read-only: no model call, no token refresh, and the credentials file is never opened.
import { run, type Result } from "./sh";
import type { State } from "./store";

/**
 * What the sign-in looks like right now. `endsAt` is an ISO time.
 *  - ended:   signed out (no `endsAt`), or its end date has passed
 *  - ok:      signed in, with the end date when the CLI gives one
 *  - unknown: `claude` is missing, timed out, or printed something else. Never holds anything.
 */
export type ClaudeLogin = { state: "ended" | "ok"; endsAt?: string } | { state: "unknown" };

/** state.json's record of the sign-in, kept only while there is an end date to follow. */
export type ClaudeLoginState = {
  /** When it ends, or ended; for a sign-out the CLI gives no date for, when the pump first saw it. */
  endsAt: string;
  /** Since when the pump has held launches for it; absent while it doesn't. */
  heldSince?: string;
  /** Why an ended sign-in holds nothing: `claudeLoginHold` is off, or the last pass couldn't read the sign-in. */
  notHeld?: "off" | "unread";
};

/** `claude auth status` takes ~0.1s; past this it counts as unknown. */
export const CLAUDE_STATUS_TIMEOUT_MS = 10_000;

const ISO_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** An ISO time in ms, or NaN for anything else. Date.parse turns a day that doesn't exist (Feb 30) into a later one, so the day is checked. */
function parseIso(v: unknown): number {
  const day = typeof v === "string" ? ISO_TIME.exec(v)?.[1] : undefined;
  const midnight = day ? Date.parse(`${day}T00:00:00Z`) : NaN;
  return Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(day!) ? Date.parse(v as string) : NaN;
}

/**
 * Reads the sign-in. Only `loggedIn` and `loginExpiresAt` are looked at, and the date is rebuilt from its parsed value:
 * the output also holds the account's email and organization, which must never be stored, logged or shown. Never throws.
 */
export function readClaudeLogin(now: number, exec: (cmd: string[], opts: { timeoutMs: number }) => Result = run): ClaudeLogin {
  try {
    const r = exec(["claude", "auth", "status"], { timeoutMs: CLAUDE_STATUS_TIMEOUT_MS });
    // run()'s code for a timeout. Any other code is read: signed out, the CLI prints its JSON and exits 1.
    if (r.code === 124) return { state: "unknown" };
    const { loggedIn, loginExpiresAt: date } = JSON.parse(r.stdout) as Record<string, unknown>;
    if (typeof loggedIn !== "boolean") return { state: "unknown" };
    const end = parseIso(date);
    // The date first: past its end, the CLI still says `loggedIn: true`.
    if (end <= now) return { state: "ended", endsAt: new Date(end).toISOString() };
    if (!loggedIn) return { state: "ended" };
    if (Number.isFinite(end)) return { state: "ok", endsAt: new Date(end).toISOString() };
    // A sign-in without an end date is fine; a date in a form we don't know isn't an answer.
    return { state: date === null || date === undefined ? "ok" : "unknown" };
  } catch {
    return { state: "unknown" };
  }
}

/**
 * Record a pass's reading in state.claudeLogin and say whether the pass holds its launches: only while the sign-in has
 * `ended` and `holdOn` (the config's claudeLoginHold). An `unknown` reading keeps the recorded date, so the fault still
 * follows it, but holds nothing. An `ok` one replaces or clears the record, which ends the hold, unless its date has
 * passed by `now`: so the pass can ask again with the same reading right before it launches.
 */
export function trackClaudeLogin(state: Pick<State, "claudeLogin">, reading: ClaudeLogin, holdOn: boolean, now: number): boolean {
  const login: ClaudeLogin = reading.state === "ok" && Date.parse(reading.endsAt ?? "") <= now ? { ...reading, state: "ended" } : reading;
  const prev = state.claudeLogin;
  const at = new Date(now).toISOString();
  const endsAt =
    login.state === "unknown" ? prev?.endsAt
    : login.state === "ok" ? login.endsAt
    : login.endsAt ?? (prev && Date.parse(prev.endsAt) <= now ? prev.endsAt : at);
  const hold = holdOn && login.state === "ended";
  if (!endsAt) delete state.claudeLogin;
  else
    state.claudeLogin = {
      endsAt,
      ...(hold ? { heldSince: prev?.heldSince ?? at } : !holdOn ? { notHeld: "off" } : login.state === "unknown" ? { notHeld: "unread" } : {}),
    };
  return hold;
}
