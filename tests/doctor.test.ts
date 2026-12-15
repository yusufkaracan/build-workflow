import { describe, expect, test } from "bun:test";
import { ignoredOwnerSettings, type Config } from "../src/config";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctorExitCode, readCiBlockedStrict, renderChecks, runDoctor, type Check, type DoctorIO } from "../src/doctor";
import { ownerAttention } from "../src/attention";
import { faultsFrom, type PipelineFaultKind } from "../src/faults";
import { recentCiBlocked } from "../src/prwait";
import { describeSelfUpdate, transientReason } from "../src/selfupdate";
import { webhookHash, type Job } from "../src/store";
import type { T3Inventory, T3Worktree } from "../src/t3worktrees";

const HOOK = "https://t3.example/hooks/agent-job";
const NOW = Date.parse("2026-12-03T12:00:00Z");
const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const PROXY = "http://127.0.0.1:8317/v1";

type Fake = DoctorIO & { fetched: string[] };

/** A healthy machine: every check passes. Each test breaks one thing. */
function fakeIO(over: Partial<DoctorIO> & { proxyUrl?: string } = {}): Fake {
  const fetched: string[] = [];
  const { proxyUrl = PROXY, ...io } = over;
  const cfg = { owners: ["octo"], grindDir: "/grind", exclude: [], review: { proxyUrl } } as unknown as Config;
  return {
    fetched,
    which: () => true,
    ghAuthed: () => true,
    loadConfig: () => cfg,
    exists: () => true,
    readWebhook: () => HOOK,
    loadState: () => ({}),
    readProxyKey: () => "proxy-key",
    fetch: async (url) => {
      fetched.push(url);
      return { ok: true, status: 200 };
    },
    fetchQuota: async () => ({ state: "normal", detail: "fine" }),
    timerActive: () => true,
    paused: () => false,
    t3Worktrees: () => t3inv(12, 2),
    readStatus: () => ({ at: minsAgo(5), decision: "idle" }),
    listJobs: () => [],
    readCiBlocked: () => ({}),
    ignoredOwnerSettings: () => [],
    now: () => NOW,
    ...io,
  };
}

/** An inventory of n T3 worktrees, r of them removable. */
function t3inv(n: number, r: number, readable = true): T3Inventory {
  const worktrees = Array.from({ length: n }, (_, i) => ({ path: `/t3/worktrees/p/w${i}`, removable: readable && i < r }) as T3Worktree);
  return {
    t3Home: "/t3",
    worktreesDir: "/t3/worktrees",
    state: readable ? { readable: true, threads: 40 } : { readable: false, reason: "database is locked" },
    worktrees,
    removable: worktrees.filter((w) => w.removable).length,
    errors: [],
  };
}

const line = (checks: Check[], label: string) => checks.find((c) => c.label === label);
const statuses = (checks: Check[]) => checks.filter((c) => c.status !== "ok").map((c) => `${c.status} ${c.label}`);

describe("doctor", () => {
  test("a healthy machine passes every check, in today's order, and exits 0", async () => {
    const io = fakeIO();
    const checks = await runDoctor(io);
    expect(checks.map((c) => c.label)).toEqual([
      "gh on PATH", "git on PATH", "claude on PATH", "codex on PATH", "flock on PATH", "timeout on PATH", "systemctl on PATH",
      "gh is authenticated", "this machine's config", "repos folder exists", "council skill installed",
      "webhook URL configured", "webhook accepting launches",
      "CLIProxyAPI URL safe for its key", "CLIProxyAPI key for the Codex review", "CLIProxyAPI answering",
      "quota dashboard reachable", "agent-pump.timer active", "agentctl wrapper on PATH", "not paused", "owner settings",
      "live checkout self-update", "T3 worktrees", "pipeline faults", "repos on hold",
    ]);
    expect(statuses(checks)).toEqual([]);
    expect(doctorExitCode(checks)).toBe(0);
    expect(io.fetched).toEqual([`${PROXY}/models`]);
  });

  test("lines keep the `<glyph> <label> — <detail>` format", () => {
    expect(renderChecks([
      { status: "ok", label: "gh on PATH" },
      { status: "warn", label: "not paused", detail: "x" },
      { status: "fail", label: "webhook URL configured", detail: "/s/webhook-url" },
    ])).toBe("✓ gh on PATH\n⚠ not paused — x\n✗ webhook URL configured — /s/webhook-url");
  });

  test("proxyUrl set without a key file is a warning that says the Codex CLI's own login is used, and exits 0", async () => {
    const io = fakeIO({ readProxyKey: () => null });
    const checks = await runDoctor(io);
    expect(statuses(checks)).toEqual(["warn CLIProxyAPI key for the Codex review"]);
    expect(line(checks, "CLIProxyAPI key for the Codex review")?.detail).toContain("the Codex review uses the Codex CLI's own login");
    expect(line(checks, "CLIProxyAPI answering")).toBeUndefined();
    expect(doctorExitCode(checks)).toBe(0);
    expect(io.fetched).toEqual([]);
  });

  test("without proxyUrl no CLIProxyAPI line is printed and nothing is fetched", async () => {
    for (const proxyUrl of ["", "  "]) {
      const io = fakeIO({ proxyUrl, readProxyKey: () => null });
      const checks = await runDoctor(io);
      expect(checks.filter((c) => c.label.startsWith("CLIProxyAPI"))).toEqual([]);
      expect(doctorExitCode(checks)).toBe(0);
      expect(io.fetched).toEqual([]);
    }
  });

  test("a proxyUrl unsafe for its key is a warning and the key is never sent", async () => {
    const io = fakeIO({ proxyUrl: "http://10.0.0.5:8317/v1" });
    const checks = await runDoctor(io);
    expect(statuses(checks)).toEqual(["warn CLIProxyAPI URL safe for its key"]);
    expect(doctorExitCode(checks)).toBe(0);
    expect(io.fetched).toEqual([]);
  });

  test("a proxy that doesn't answer, or answers with an error, is a warning", async () => {
    const down = await runDoctor(fakeIO({ fetch: async () => Promise.reject(new Error("ECONNREFUSED")) }));
    expect(statuses(down)).toEqual(["warn CLIProxyAPI answering"]);
    expect(line(down, "CLIProxyAPI answering")?.detail).toBe(`no answer from ${PROXY}`);
    expect(doctorExitCode(down)).toBe(0);
    const refused = await runDoctor(fakeIO({ fetch: async () => ({ ok: false, status: 401 }) }));
    expect(line(refused, "CLIProxyAPI answering")).toEqual({ status: "warn", label: "CLIProxyAPI answering", detail: `HTTP 401 from ${PROXY}` });
    expect(doctorExitCode(refused)).toBe(0);
  });

  test("paused, codex missing, no council skill and no agentctl wrapper are warnings only", async () => {
    const checks = await runDoctor(fakeIO({
      paused: () => true,
      which: (bin) => bin !== "codex" && bin !== "agentctl",
      exists: (p) => !p.endsWith("SKILL.md"),
    }));
    expect(statuses(checks)).toEqual(["warn codex on PATH", "warn council skill installed", "warn agentctl wrapper on PATH", "warn not paused"]);
    expect(line(checks, "not paused")?.detail).toContain("agentctl resume");
    expect(doctorExitCode(checks)).toBe(0);
  });

  test("a refused launch recorded for the current webhook URL fails", async () => {
    const webhookError = { urlHash: webhookHash(HOOK), status: 404, message: "hook_not_found", since: "2026-12-01T06:00:00Z", lastAt: "2026-12-01T06:10:00Z", count: 3 };
    const io = fakeIO({ loadState: () => ({ webhookError }) });
    const checks = await runDoctor(io);
    expect(statuses(checks)).toEqual(["fail webhook accepting launches"]);
    expect(line(checks, "webhook accepting launches")?.detail).toContain("HTTP 404 (hook_not_found)");
    expect(doctorExitCode(checks)).toBe(1);
    expect(io.fetched).not.toContain(HOOK); // only the proxy probe uses fetch
    // A record for an older URL doesn't count.
    const old = await runDoctor(fakeIO({ loadState: () => ({ webhookError: { ...webhookError, urlHash: webhookHash("https://old") } }) }));
    expect(doctorExitCode(old)).toBe(0);
  });

  test("a missing webhook URL fails", async () => {
    const checks = await runDoctor(fakeIO({ readWebhook: () => null }));
    expect(statuses(checks)).toEqual(["fail webhook URL configured"]);
    expect(doctorExitCode(checks)).toBe(1);
  });

  test("an inactive timer fails", async () => {
    const checks = await runDoctor(fakeIO({ timerActive: () => false }));
    expect(statuses(checks)).toEqual(["fail agent-pump.timer active"]);
    expect(doctorExitCode(checks)).toBe(1);
  });

  test("quota state unknown fails", async () => {
    const checks = await runDoctor(fakeIO({ fetchQuota: async () => ({ state: "unknown", detail: "quota dashboard unreachable (ECONNREFUSED)" }) }));
    expect(statuses(checks)).toEqual(["fail quota dashboard reachable"]);
    expect(doctorExitCode(checks)).toBe(1);
  });

  test("a missing required binary, gh logged out, a config that won't load or a missing repos folder fail", async () => {
    for (const bin of ["gh", "git", "claude", "flock", "timeout", "systemctl"])
      expect(doctorExitCode(await runDoctor(fakeIO({ which: (b) => b !== bin })))).toBe(1);
    expect(statuses(await runDoctor(fakeIO({ ghAuthed: () => false })))).toEqual(["fail gh is authenticated"]);
    const noConfig = await runDoctor(fakeIO({ loadConfig: () => { throw new Error("not configured"); } }));
    expect(statuses(noConfig)).toEqual(["fail this machine's config"]);
    expect(noConfig.some((c) => c.label === "quota dashboard reachable")).toBe(false);
    expect(statuses(await runDoctor(fakeIO({ exists: (p) => p !== "/grind" })))).toEqual(["fail repos folder exists"]);
  });

  test("doctorExitCode: 1 on any fail, 0 for warnings alone", () => {
    expect(doctorExitCode([])).toBe(0);
    expect(doctorExitCode([{ status: "ok", label: "a" }, { status: "warn", label: "b" }])).toBe(0);
    expect(doctorExitCode([{ status: "warn", label: "b" }, { status: "fail", label: "c" }])).toBe(1);
  });
});

describe("doctor: owner settings", () => {
  const settingsIO = (body: string | null) => {
    const file = join(mkdtempSync(join(tmpdir(), "doctor-settings-")), "settings.json");
    if (body !== null) writeFileSync(file, body);
    return fakeIO({ ignoredOwnerSettings: () => ignoredOwnerSettings(file) });
  };

  test("✓ with no file or when every entry applies", async () => {
    for (const body of [null, "{}", JSON.stringify({ maxWorkers: 15, reservePct: -250 })]) {
      const checks = await runDoctor(settingsIO(body));
      expect(line(checks, "owner settings")).toEqual({ status: "ok", label: "owner settings", detail: "every entry applies" });
      expect(statuses(checks)).toEqual([]);
    }
  });

  test("⚠ naming each ignored entry and why, and the exit code doesn't change", async () => {
    const checks = await runDoctor(settingsIO(JSON.stringify({ maxWorkers: 99, bogus: 1 })));
    const c = line(checks, "owner settings")!;
    expect(c.status).toBe("warn");
    expect(c.detail).toContain("maxWorkers = 99 (maxWorkers must be a whole number from 0 to 15)");
    expect(c.detail).toContain("bogus = 1 (unknown setting)");
    expect(statuses(checks)).toEqual(["warn owner settings"]);
    expect(doctorExitCode(checks)).toBe(0);
  });

  test("⚠, never ✗, for a file that isn't JSON or a check that throws", async () => {
    const notJson = await runDoctor(settingsIO("{not json"));
    expect(line(notJson, "owner settings")?.detail).toContain("whole file (not valid JSON)");
    expect(statuses(notJson)).toEqual(["warn owner settings"]);
    expect(doctorExitCode(notJson)).toBe(0);
    const threw = await runDoctor(fakeIO({ ignoredOwnerSettings: () => { throw new Error("EACCES"); } }));
    expect(statuses(threw)).toEqual(["warn owner settings"]);
    expect(line(threw, "owner settings")?.detail).toContain("EACCES");
    const many = await runDoctor(settingsIO(JSON.stringify(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`junk${i}`, i])))));
    const detail = line(many, "owner settings")!.detail!;
    expect(detail).toEndWith("junk0 = 0 (unknown setting); junk1 = 1 (unknown setting); junk2 = 2 (unknown setting); junk3 = 3 (unknown setting); junk4 = 4 (unknown setting); and 495 more");
    for (const thrown of [null, undefined, "boom\nline"]) {
      const odd = await runDoctor(fakeIO({ ignoredOwnerSettings: () => { throw thrown; } }));
      expect(line(odd, "owner settings")).toEqual({ status: "warn", label: "owner settings", detail: expect.stringContaining(`not checked (${String(thrown).replace("\n", " ")})`) });
    }
    // An entry's key can't add a line to doctor's output, which a self-update reads line by line.
    const sneaky = await runDoctor(settingsIO(JSON.stringify({ "x\n✗ gh is authenticated": 1 })));
    expect(renderChecks(sneaky).split("\n")).toHaveLength(sneaky.length);
    expect(renderChecks(sneaky)).not.toContain("\n✗");
    expect(doctorExitCode(threw)).toBe(0);
  });
});

describe("doctor: T3 worktrees", () => {
  test("✓ with counts; ⚠ at 10 or more removable or with T3's state unreadable; never ✗, so the exit code stays 0", async () => {
    const cases: [T3Inventory | (() => never), Check["status"], string][] = [
      [t3inv(12, 2), "ok", "12 worktrees, 2 removable"],
      [t3inv(30, 9), "ok", "30 worktrees, 9 removable"],
      [t3inv(30, 10), "warn", "30 worktrees, 10 removable; run agentctl t3-worktrees --prune"],
      [t3inv(5, 0, false), "warn", "5 worktrees; T3 thread state unreadable (database is locked): cleanup disabled"],
      [() => { throw new Error("git missing"); }, "warn", "inventory failed (git missing): cleanup disabled"],
    ];
    for (const [inv, status, detail] of cases) {
      const checks = await runDoctor(fakeIO({ t3Worktrees: typeof inv === "function" ? inv : () => inv }));
      expect(line(checks, "T3 worktrees")).toEqual({ status, label: "T3 worktrees", detail });
      expect(doctorExitCode(checks)).toBe(0);
    }
  });

  test("gets the pump's cached repo list, so it stays local", async () => {
    const repoCache = { at: "2026-12-03T00:00:00Z", repos: [] };
    let seen: unknown;
    await runDoctor(fakeIO({ loadState: () => ({ repoCache }), t3Worktrees: (_cfg, state) => ((seen = state.repoCache), t3inv(0, 0)) }));
    expect(seen).toBe(repoCache);
  });
});

describe("doctor: the live checkout's self-update", () => {
  const SHA = "b".repeat(40);
  const withSelfUpdate = (selfUpdate: boolean, state: Record<string, unknown>) =>
    fakeIO({ loadConfig: () => ({ owners: ["octo"], grindDir: "/grind", review: {}, selfUpdate }) as unknown as Config, loadState: () => state });
  test("off: ✓", async () => {
    expect(line(await runDoctor(withSelfUpdate(false, { selfUpdate: { target: SHA } })), "live checkout self-update")?.status).toBe("ok");
  });
  test("on and nothing held: ✓; holding or skipped: ⚠; a failed update still holding: ✗ and exit 1", async () => {
    const at = "2026-12-03T10:00:00.000Z";
    const cases: [Record<string, unknown>, string][] = [
      [{ checkedAt: at }, "ok"],
      [{ target: SHA, since: at }, "warn"],
      [{ skipped: { reason: "dirty", target: SHA, detail: "live checkout has uncommitted changes; update to bbbbbbb skipped", at } }, "warn"],
      [{ skipped: { reason: "diverged", target: SHA, detail: "live checkout has diverged from origin/main; update to bbbbbbb skipped", at } }, "warn"],
      [{ target: SHA, since: at, failed: { target: SHA, from: "a".repeat(40), step: "bun test", at } }, "fail"],
    ];
    for (const [su, status] of cases) {
      const checks = await runDoctor(withSelfUpdate(true, { selfUpdate: su }));
      expect(line(checks, "live checkout self-update")?.status).toBe(status as Check["status"]);
      expect(doctorExitCode(checks)).toBe(status === "fail" ? 1 : 0);
    }
    const failed = await runDoctor(withSelfUpdate(true, { selfUpdate: cases[4][0] }));
    expect(line(failed, "live checkout self-update")?.detail).toStartWith("self-update to bbbbbbb failed at bun test; rolled back to aaaaaaa");
  });  test("off, with an interrupted update or a failed rollback kept: ⚠ naming the commit, never ✗", async () => {
    const at = "2026-12-03T10:00:00.000Z";
    for (const su of [
      { updating: { from: "a".repeat(40), to: SHA, at } },
      { failed: { target: SHA, from: "a".repeat(40), step: "bun test", at, rollbackError: "HEAD is at bbbbbbb and wasn't reset" } },
    ]) {
      const checks = await runDoctor(withSelfUpdate(false, { selfUpdate: su }));
      const l = line(checks, "live checkout self-update");
      expect(l?.status).toBe("warn");
      expect(l?.detail).toStartWith("off, but ");
      expect(l?.detail).toContain("bbbbbbb");
      expect(l?.detail).toContain("agentctl self-update --clear");
      // Its fault isn't listed again under the pipeline faults: the line above is the self-update's own.
      expect(line(checks, "pipeline faults")?.detail).not.toContain("turned off");
      expect(doctorExitCode(checks)).toBe(0);
    }
  });
});

describe("doctor: the live checkout behind origin, with self-update off", () => {
  const live = (hoursBehind: number | null, over: Record<string, unknown> = {}) =>
    fakeIO({
      loadState: () => ({
        liveCheckout: { checkedAt: minsAgo(5), path: "/srv/bw", branch: "main", defaultBranch: "main", head: "a".repeat(40), target: "b".repeat(40), behind: 10, dirty: false, ...(hoursBehind === null ? {} : { behindSince: minsAgo(hoursBehind * 60) }), ...over },
      }) as any,
    });
  const OFF = "off (set \"selfUpdate\": true in ~/.agent-workflow/config.json to turn it on)";
  test("current: ✓ with the usual text", async () => {
    expect(line(await runDoctor(live(null)), "live checkout self-update")).toEqual({ status: "ok", label: "live checkout self-update", detail: OFF });
  });
  test("behind for under 24h: still ✓, with how far behind and since when; no fault", async () => {
    const checks = await runDoctor(live(23.9));
    expect(line(checks, "live checkout self-update")).toEqual({ status: "ok", label: "live checkout self-update", detail: `${OFF}; 10 commits behind origin/main since ${minsAgo(23.9 * 60).slice(0, 16).replace("T", " ")} UTC` });
    expect(line(checks, "pipeline faults")?.status).toBe("ok");
  });
  test("behind for 24h: ⚠ on both lines, exit code unchanged; count unknown says just 'behind'", async () => {
    const checks = await runDoctor(live(24, { behind: undefined }));
    expect(line(checks, "live checkout self-update")?.status).toBe("warn");
    expect(line(checks, "live checkout self-update")?.detail).toContain("; behind origin/main since ");
    expect(line(checks, "pipeline faults")?.detail).toStartWith("The pipeline is running code behind origin/main — Run `git -C /srv/bw pull --ff-only origin main`");
    expect(doctorExitCode(checks)).toBe(0);
  });
  test("with self-update on, a leftover reading adds nothing to the line", async () => {
    const io = live(30);
    io.loadConfig = () => ({ owners: ["octo"], grindDir: "/grind", review: {}, selfUpdate: true }) as unknown as Config;
    const l = line(await runDoctor(io), "live checkout self-update");
    expect(l?.detail).not.toContain("behind");
  });
});

describe("doctor: pipeline faults and repos on hold", () => {
  const cfgWith = (over: Record<string, unknown> = {}) => ({ owners: ["octo"], grindDir: "/grind", review: {}, exclude: [], ...over }) as unknown as Config;
  const stalled = (id: string, m: number) => ({ id, repo: "octo/app", mode: "implement", status: "stalled", issue: 7, createdAt: minsAgo(m + 60), startedAt: minsAgo(m + 59), finishedAt: minsAgo(m), summary: "no heartbeat" }) as Job;
  /** One input per fault kind but self-update, each enough to raise it. */
  const FAULT_INPUTS: Record<Exclude<PipelineFaultKind, "self-update">, Partial<DoctorIO>> = {
    "pump-not-ticking": { readStatus: () => ({ at: minsAgo(45) }) },
    "claude-login": { loadState: () => ({ claudeLogin: { endsAt: minsAgo(60), heldSince: minsAgo(55) } }) },
    "quota-unknown": { loadState: () => ({ quotaUnknownSince: minsAgo(120) }) },
    "workers-not-starting": { listJobs: () => [stalled("j1", 60), stalled("j2", 20)].map((j) => ({ ...j, startedAt: undefined })) },
    "repeated-stalls": { listJobs: () => [stalled("j1", 300), stalled("j2", 60)] },
    "leftover-worktrees": { loadState: () => ({ stuckWorktrees: [{ path: "/w/j9", jobId: "j9", error: "EACCES", since: minsAgo(90) }] }) },
    "decision-unrecorded": { loadState: () => ({ decisionFailures: { "octo/app#9": { since: minsAgo(45), lastAt: minsAgo(15), count: 2, error: "gh issue close 9 failed (1): HTTP 502" } } }) },
    "codex-review-failing": { loadState: () => ({ codexReview: { failure: { since: minsAgo(300), lastAt: minsAgo(20), count: 2, exit: 1, viaProxy: true, error: "stream error: error sending request for url (<url>)" } } }) },
    "live-checkout-behind": { loadState: () => ({ liveCheckout: { checkedAt: minsAgo(10), path: "/srv/build-workflow", branch: "main", defaultBranch: "main", head: "a".repeat(40), target: "b".repeat(40), behind: 10, dirty: false, behindSince: minsAgo(25 * 60) } }) },
    "repo-lookup-failing": { loadState: () => ({ repoCache: { at: minsAgo(5), repos: [{ slug: "octo/app", localPath: "/grind/app", defaultBranch: "master", hasWorkflows: false, pushedAt: "", eligible: true, lookupFailedSince: minsAgo(90), lookupError: "HTTP 502: Bad Gateway" }] } }) },
    "upkeep-failing": { loadState: () => ({ upkeepFailures: { umbrella: { "octo/app": { since: minsAgo(181), lastAt: minsAgo(1), count: 18, error: "umbrella read returned no data: HTTP 401: Bad credentials" } } } }) },
    "launch-failing": { listJobs: () => [90, 60, 30].map((m) => ({ ...stalled(`j${m}`, m), status: "failed", summary: "launch failed: gh down", launchFailed: true, labelStepFailed: "edit" }) as Job) },
    "digest-overdue": { loadState: () => ({ digest: { lastAt: minsAgo(27 * 60) } }) },
    "t3-schedule": { loadState: () => ({ t3Schedules: { "Agent digest": { "outdated prompt": minsAgo(60) } } }) },
    "tick-failing": { loadState: () => ({ tickFailure: { since: minsAgo(25), lastAt: minsAgo(5), count: 3, error: "gh search issues failed (1): HTTP 403: You have exceeded a secondary rate limit" } }) },
  };
  /** The faults the digest and overview compute from the same inputs. */
  const expectedFaults = async (io: DoctorIO) => faultsFrom(io.readStatus(), io.loadState(), io.listJobs(), NOW);

  test("healthy: ✓ none on both lines", async () => {
    const checks = await runDoctor(fakeIO());
    expect(line(checks, "pipeline faults")).toEqual({ status: "ok", label: "pipeline faults", detail: "none" });
    expect(line(checks, "repos on hold")).toEqual({ status: "ok", label: "repos on hold", detail: "none" });
  });

  for (const [kind, over] of Object.entries(FAULT_INPUTS)) {
    test(`${kind}: ⚠ pipeline faults naming it, with its action; exit 0`, async () => {
      const io = fakeIO(over);
      const want = await expectedFaults(io);
      expect(want.map((f) => f.kind)).toEqual([kind as PipelineFaultKind]);
      const checks = await runDoctor(io);
      // The live checkout's own line turns ⚠ along with it, as its note says how far behind.
      expect(statuses(checks)).toEqual(kind === "live-checkout-behind" ? ["warn live checkout self-update", "warn pipeline faults"] : ["warn pipeline faults"]);
      expect(line(checks, "pipeline faults")?.detail).toBe(`${want[0].title} — ${want[0].action}`);
      expect(doctorExitCode(checks)).toBe(0);
    });
  }

  test("several faults: one line, in the digest's order", async () => {
    const io = fakeIO({
      readStatus: () => ({}),
      loadState: () => ({ quotaUnknownSince: minsAgo(120), stuckWorktrees: [{ path: "/w/j9", jobId: "j9", error: "EACCES", since: minsAgo(90) }] }),
      listJobs: () => [stalled("j1", 300), stalled("j2", 60)],
    });
    const want = await expectedFaults(io);
    expect(want.map((f) => f.kind)).toEqual(["pump-not-ticking", "quota-unknown", "repeated-stalls", "leftover-worktrees"]);
    const checks = await runDoctor(io);
    expect(line(checks, "pipeline faults")?.detail).toBe(want.map((f) => `${f.title} — ${f.action}`).join("; "));
    expect(line(checks, "pipeline faults")?.detail).toStartWith("The pump isn't ticking — Check `systemctl --user status agent-pump.timer`");
  });

  test("a self-update fault stays on its own line, not in pipeline faults", async () => {
    const SHA = "b".repeat(40);
    const at = minsAgo(30);
    for (const selfUpdate of [
      { target: SHA, since: at, failed: { target: SHA, from: "a".repeat(40), step: "bun test", at } },
      { skipped: { reason: "diverged", target: SHA, detail: "live checkout has diverged from origin/main; update to bbbbbbb skipped", at } },
    ]) {
      const io = fakeIO({ loadConfig: () => cfgWith({ selfUpdate: true }), loadState: () => ({ selfUpdate }) as any });
      expect((await expectedFaults(io)).map((f) => f.kind)).toEqual(["self-update"]);
      const checks = await runDoctor(io);
      expect(line(checks, "pipeline faults")).toEqual({ status: "ok", label: "pipeline faults", detail: "none" });
      expect(line(checks, "live checkout self-update")).toEqual({ label: "live checkout self-update", ...describeSelfUpdate(cfgWith({ selfUpdate: true }), selfUpdate as any) });
    }
  });

  test("a checkout diverged, errored or behind with local changes: ⚠ repos on hold with the digest's action", async () => {
    for (const status of ["diverged", "error", "behind-dirty"]) {
      const repos = { "octo/app": { localSync: { status, detail: `${status}: 2 ahead, 3 behind`, at: minsAgo(10) } } };
      const checks = await runDoctor(fakeIO({ loadConfig: () => cfgWith(), loadState: () => ({ repos }) }));
      const item = ownerAttention({ needs: [], review: [], stacked: [], decisions: [], repoStates: repos, umbrellaFor: () => undefined });
      expect(item.map((a) => a.kind)).toEqual(["local-checkout"]);
      expect(statuses(checks)).toEqual(["warn repos on hold"]);
      expect(line(checks, "repos on hold")?.detail).toBe(`octo/app: ${item[0].title} — ${item[0].action}`);
      expect(doctorExitCode(checks)).toBe(0);
    }
    // In sync, or behind and clean, is no hold.
    for (const status of ["in-sync", "pulled", "pushed", "no-local"]) {
      const repos = { "octo/app": { localSync: { status, detail: "", at: minsAgo(10) } } };
      expect(line(await runDoctor(fakeIO({ loadState: () => ({ repos }) })), "repos on hold")?.status).toBe("ok");
    }
  });

  test("a recent ci-blocked record: ⚠ repos on hold with the digest's action; a stale one doesn't count", async () => {
    const recent = { "octo/app": { since: minsAgo(600), lastSeen: minsAgo(60), pr: 12, checks: ["test"] } };
    const checks = await runDoctor(fakeIO({ readCiBlocked: () => recent }));
    const item = ownerAttention({ needs: [], review: [], stacked: [], decisions: [], repoStates: {}, ciBlocked: recentCiBlocked(recent, NOW), umbrellaFor: () => undefined });
    expect(item.map((a) => a.kind)).toEqual(["ci-blocked"]);
    expect(statuses(checks)).toEqual(["warn repos on hold"]);
    expect(line(checks, "repos on hold")?.detail).toBe(`octo/app: ${item[0].title} — ${item[0].action}`);
    expect(doctorExitCode(checks)).toBe(0);
    // Outside recentCiBlocked's window (over 3 days old), or CI has run since: not listed.
    for (const old of [{ "octo/app": { lastSeen: minsAgo(4 * 24 * 60) } }, { "octo/app": { lastSeen: minsAgo(60), lastRan: minsAgo(30) } }]) {
      expect(recentCiBlocked(old, NOW)).toEqual({});
      expect(line(await runDoctor(fakeIO({ readCiBlocked: () => old })), "repos on hold")?.status).toBe("ok");
    }
  });

  test("both kinds of hold together, in the digest's order; an excluded repo isn't listed", async () => {
    const repos = { "octo/zed": { localSync: { status: "diverged", detail: "diverged", at: minsAgo(10) } }, "octo/skip": { localSync: { status: "error", detail: "x", at: minsAgo(10) } } };
    const checks = await runDoctor(fakeIO({
      loadConfig: () => cfgWith({ exclude: ["Octo/Skip"] }),
      loadState: () => ({ repos }),
      readCiBlocked: () => ({ "octo/app": { lastSeen: minsAgo(60) }, "octo/skip": { lastSeen: minsAgo(60) } }),
    }));
    const detail = line(checks, "repos on hold")!.detail!;
    expect(detail.split("; ").map((l) => l.split(":")[0])).toEqual(["octo/zed", "octo/app"]);
    expect(detail).not.toContain("octo/skip");
  });

  test("never ✗: every fault and both holds at once still exit 0", async () => {
    const checks = await runDoctor(fakeIO({
      loadConfig: () => cfgWith(),
      readStatus: () => ({ at: minsAgo(600) }),
      loadState: () => ({
        quotaUnknownSince: minsAgo(120), stuckWorktrees: [{ path: "/w/j9", jobId: "j9", error: "EACCES", since: minsAgo(90) }],
        repos: { "octo/app": { localSync: { status: "diverged", detail: "d", at: minsAgo(10) } } },
      }),
      listJobs: () => [stalled("j1", 300), stalled("j2", 60)],
      readCiBlocked: () => ({ "octo/app": { lastSeen: minsAgo(60) } }),
    }));
    expect(statuses(checks)).toEqual(["warn pipeline faults", "warn repos on hold"]);
    expect(doctorExitCode(checks)).toBe(0);
  });

  test("state it can't read is a warning on its own line, not a crash or a ✗", async () => {
    const checks = await runDoctor(fakeIO({ listJobs: () => { throw new Error("bad job file"); } }));
    expect(statuses(checks)).toEqual(["warn pipeline faults"]);
    expect(line(checks, "pipeline faults")?.detail).toBe("couldn't read the pipeline's state (bad job file)");
    expect(doctorExitCode(checks)).toBe(0);
  });

  test("ci-blocked.json that parses but isn't usable (null, a list, an entry with bad fields) warns on the holds line; other holds still show", async () => {
    const repos = { "octo/app": { localSync: { status: "diverged", detail: "d", at: minsAgo(10) } } };
    for (const [bad, why] of [[null, "not a JSON object"], [[], "not a JSON object"], [{ "octo/ci": { lastSeen: minsAgo(60), checks: "test" } }, ""]] as const) {
      const checks = await runDoctor(fakeIO({ loadState: () => ({ repos }), readCiBlocked: () => bad as any }));
      expect(statuses(checks)).toEqual(["warn repos on hold"]);
      const parts = line(checks, "repos on hold")!.detail!.split("; ");
      expect(parts[0]).toStartWith(`couldn't read ci-blocked.json (${why}`);
      expect(parts.slice(1).map((l) => l.split(":")[0])).toEqual(["octo/app"]);
      expect(doctorExitCode(checks)).toBe(0);
    }
  });

  test("an unreadable ci-blocked.json warns on the holds line only, and the other holds still show", async () => {
    const repos = { "octo/app": { localSync: { status: "diverged", detail: "d", at: minsAgo(10) } } };
    const checks = await runDoctor(fakeIO({ loadState: () => ({ repos }), readCiBlocked: () => { throw new Error("Unexpected end of JSON input"); } }));
    expect(statuses(checks)).toEqual(["warn repos on hold"]);
    const detail = line(checks, "repos on hold")!.detail!;
    expect(detail).toStartWith("couldn't read ci-blocked.json (Unexpected end of JSON input); octo/app: Local checkout out of sync with origin — ");
    expect(doctorExitCode(checks)).toBe(0);
  });

  test("readCiBlockedStrict: {} only when the file is missing (ENOENT); corrupt JSON or any other read error throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-ci-"));
    const file = join(dir, "ci-blocked.json");
    expect(readCiBlockedStrict(file)).toEqual({});
    writeFileSync(file, JSON.stringify({ "octo/app": { lastSeen: "2026-12-03T11:00:00Z" } }));
    expect(readCiBlockedStrict(file)).toEqual({ "octo/app": { lastSeen: "2026-12-03T11:00:00Z" } });
    writeFileSync(file, "{\"octo/app\": ");
    expect(() => readCiBlockedStrict(file)).toThrow();
    // A directory where the file should be: EISDIR.
    expect(() => readCiBlockedStrict(dir)).toThrow();
    // A parent folder that can't be read: existsSync() says false, but the read fails with EACCES (root reads anyway).
    if (process.getuid?.() !== 0) {
      const locked = join(dir, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "ci-blocked.json"), "{}");
      chmodSync(locked, 0o000);
      try {
        expect(() => readCiBlockedStrict(join(locked, "ci-blocked.json"))).toThrow(expect.objectContaining({ code: "EACCES" }));
      } finally {
        chmodSync(locked, 0o700);
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("without a config the faults line stays and the holds line is left out", async () => {
    const checks = await runDoctor(fakeIO({ loadConfig: () => { throw new Error("not configured"); }, readStatus: () => ({ at: minsAgo(45) }) }));
    expect(line(checks, "pipeline faults")?.status).toBe("warn");
    expect(line(checks, "repos on hold")).toBeUndefined();
  });

  test("reads only through DoctorIO: no fetch beyond the proxy probe", async () => {
    const io = fakeIO({ readStatus: () => ({ at: minsAgo(45) }), readCiBlocked: () => ({ "octo/app": { lastSeen: minsAgo(60) } }) });
    await runDoctor(io);
    expect(io.fetched).toEqual([`${PROXY}/models`]);
  });
});

describe("doctor's output, as a self-update reads it", () => {
  const asStep = async (io: Fake) => {
    const checks = await runDoctor(io);
    expect(doctorExitCode(checks)).toBe(1);
    return transientReason("doctor", { code: 1, stdout: renderChecks(checks), stderr: "" });
  };

  test("a ✗ from a check the update can't cause is an outside reason, retried", async () => {
    expect(await asStep(fakeIO({ ghAuthed: () => false }))).toBe("gh is authenticated");
    expect(await asStep(fakeIO({ fetchQuota: async () => ({ state: "unknown", detail: "fetch failed" }) }))).toBe("quota dashboard reachable");
    expect(await asStep(fakeIO({ timerActive: () => false }))).toBe("agent-pump.timer active");
    const webhookError = { urlHash: webhookHash(HOOK), status: 404, message: "hook_not_found", since: minsAgo(30), lastAt: minsAgo(5), count: 3 };
    expect(await asStep(fakeIO({ loadState: () => ({ webhookError }) }))).toBe("webhook accepting launches");
  });

  test("a ✗ the update could cause is a real failure", async () => {
    expect(await asStep(fakeIO({ loadConfig: () => { throw new Error("bad JSON"); } }))).toBeNull();
    expect(await asStep(fakeIO({ exists: () => false }))).toBeNull();
    expect(await asStep(fakeIO({ ghAuthed: () => false, which: (b) => b !== "flock" }))).toBeNull();
  });
});
