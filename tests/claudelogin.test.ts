import { describe, expect, test } from "bun:test";
import { CLAUDE_STATUS_TIMEOUT_MS, readClaudeLogin, trackClaudeLogin, type ClaudeLoginState } from "../src/claudelogin";
import { CLAUDE_LOGIN_WARN_HOURS, faultLine, faultsFrom, pipelineFaults } from "../src/faults";
import type { State } from "../src/store";

// Every test passes its own runner: the real `claude` is never run and ~/.claude never read.
const NOW = Date.parse("2026-12-14T10:00:00Z");
const iso = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const says = (out: unknown, code = 0) => readClaudeLogin(NOW, () => ({ code, stdout: typeof out === "string" ? out : JSON.stringify(out), stderr: "" }));

describe("readClaudeLogin", () => {
  test("asks `claude auth status`, with a short timeout", () => {
    const calls: unknown[] = [];
    readClaudeLogin(NOW, (cmd, opts) => (calls.push([cmd, opts]), { code: 0, stdout: "{}", stderr: "" }));
    expect(calls).toEqual([[["claude", "auth", "status"], { timeoutMs: CLAUDE_STATUS_TIMEOUT_MS }]]);
  });

  test("signed in, with an end date ahead or none", () => {
    expect(says({ loggedIn: true, loginExpiresAt: "2026-12-17T09:05:59Z" })).toEqual({ state: "ok", endsAt: "2026-12-17T09:05:59.000Z" });
    expect(says({ loggedIn: true, loginExpiresAt: "2026-12-17T11:05:59.000+02:00" })).toEqual({ state: "ok", endsAt: "2026-12-17T09:05:59.000Z" });
    expect(says({ loggedIn: true, loginExpiresAt: null })).toEqual({ state: "ok" });
    expect(says({ loggedIn: true })).toEqual({ state: "ok" });
  });

  test("ended: the date has passed though loggedIn is still true, or loggedIn is false, which exits 1", () => {
    expect(says({ loggedIn: true, loginExpiresAt: iso(-1) })).toEqual({ state: "ended", endsAt: iso(-1) });
    expect(says({ loggedIn: true, loginExpiresAt: iso(0) })).toEqual({ state: "ended", endsAt: iso(0) });
    expect(says({ loggedIn: false, loginExpiresAt: null }, 1)).toEqual({ state: "ended" });
  });

  test("unknown: no binary, a timeout, or anything but the expected JSON", () => {
    expect(readClaudeLogin(NOW, () => { throw new Error("ENOENT: claude"); })).toEqual({ state: "unknown" });
    // A timed-out call counts as unknown whatever it printed before it was stopped.
    expect(says({ loggedIn: false }, 124)).toEqual({ state: "unknown" });
    for (const out of ["", "Not logged in", "null", "[]", "{}", '"x"', { loggedIn: "false" }, { loggedIn: null, loginExpiresAt: iso(5) }, { loginExpiresAt: iso(-1) }, { loggedIn: "true", loginExpiresAt: iso(-1) }]) expect(says(out, 1)).toEqual({ state: "unknown" });
    for (const date of ["soon", "", "1", "2026", "2026-13-45T00:00:00Z", "2026-02-30T10:00:00Z", "2026-02-30T10:00:00+02:00", 1, 1765962359000, {}, true]) expect(says({ loggedIn: true, loginExpiresAt: date })).toEqual({ state: "unknown" });
  });
});

describe("trackClaudeLogin", () => {
  const track = (prev: ClaudeLoginState | undefined, login: Parameters<typeof trackClaudeLogin>[1], holdOn = true) => {
    const s: Pick<State, "claudeLogin"> = prev ? { claudeLogin: prev } : {};
    return { held: trackClaudeLogin(s, login, holdOn, NOW), s: s.claudeLogin };
  };

  test("signed out without a date: ended when first seen, or at the recorded end once that has passed", () => {
    expect(track(undefined, { state: "ended" })).toEqual({ held: true, s: { endsAt: iso(0), heldSince: iso(0) } });
    expect(track({ endsAt: iso(40) }, { state: "ended" })).toEqual({ held: true, s: { endsAt: iso(0), heldSince: iso(0) } });
    expect(track({ endsAt: iso(-3), heldSince: iso(-2) }, { state: "ended" })).toEqual({ held: true, s: { endsAt: iso(-3), heldSince: iso(-2) } });
  });

  test("unknown keeps the recorded date and never holds; with nothing recorded it records nothing", () => {
    expect(track({ endsAt: iso(-3), heldSince: iso(-2) }, { state: "unknown" })).toEqual({ held: false, s: { endsAt: iso(-3), notHeld: "unread" } });
    expect(track(undefined, { state: "unknown" })).toEqual({ held: false, s: undefined });
  });

  test("ok replaces the record, or clears it when there's no date", () => {
    expect(track({ endsAt: iso(-3), heldSince: iso(-2) }, { state: "ok", endsAt: iso(700) })).toEqual({ held: false, s: { endsAt: iso(700) } });
    expect(track({ endsAt: iso(-3), heldSince: iso(-2) }, { state: "ok" })).toEqual({ held: false, s: undefined });
  });

  test("an ok reading whose date has passed since counts as ended", () => {
    expect(track(undefined, { state: "ok", endsAt: iso(-1) })).toEqual({ held: true, s: { endsAt: iso(-1), heldSince: iso(0) } });
    expect(track(undefined, { state: "ok", endsAt: iso(-1) }, false)).toEqual({ held: false, s: { endsAt: iso(-1), notHeld: "off" } });
  });

  test("with the hold off, it only records", () => {
    expect(track(undefined, { state: "ended", endsAt: iso(-1) }, false)).toEqual({ held: false, s: { endsAt: iso(-1), notHeld: "off" } });
  });
});

describe("the claude-login fault", () => {
  const faults = (claudeLogin?: ClaudeLoginState) => pipelineFaults({ now: NOW, statusAt: iso(0), jobs: [], claudeLogin });

  test("a warning from 72h before the end, with the end time", () => {
    expect(CLAUDE_LOGIN_WARN_HOURS).toBe(72);
    expect(faults()).toEqual([]);
    expect(faults({ endsAt: iso(73) })).toEqual([]);
    expect(faults({ endsAt: "garbage" })).toEqual([]);
    expect(faults({ endsAt: "2026-12-17T09:05:59.000Z" })).toEqual([{
      kind: "claude-login",
      title: "This machine's Claude sign-in ends 2026-12-17 09:05 UTC",
      detail: "That's in 71h; after it no Claude worker can run, so the pump holds launches until there's a new sign-in",
      action: "Run `claude auth login` on this machine",
      severity: "warn",
    }]);
    expect(faults({ endsAt: iso(5), notHeld: "off" })[0].detail).toContain("launches go on, since claudeLoginHold is false");
  });

  test("once ended, a full fault that says since when, and whether launches are held", () => {
    expect(faults({ endsAt: iso(-2), heldSince: iso(-1) })).toEqual([{
      kind: "claude-login",
      title: "This machine's Claude sign-in has ended, and launches are held",
      detail: "Ended 2026-12-14 08:00 UTC; launches have been held since 2026-12-14 09:00 UTC, because no Claude worker can run without it",
      action: "Run `claude auth login` on this machine",
      since: iso(-2),
    }]);
    // The end passed since the pump's last run.
    expect(faults({ endsAt: iso(0) })[0]).toMatchObject({ title: "This machine's Claude sign-in has ended", detail: expect.stringContaining("the pump holds launches from its next run") });
  });

  test("reaches doctor, status, the digest and the overview through faultsFrom", () => {
    const [f] = faultsFrom({ at: iso(0) }, { claudeLogin: { endsAt: iso(-2), heldSince: iso(-1) } }, [], NOW);
    expect(faultLine(f)).toBe("This machine's Claude sign-in has ended, and launches are held — Run `claude auth login` on this machine");
  });
});
