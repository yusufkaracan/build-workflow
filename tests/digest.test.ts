import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readConfig, type Config } from "../src/config";
import type { Decision, Recorded } from "../src/decisions";
import { CLOSING_MARK, digest, runDigest, type DigestIO } from "../src/digest";
import type { IssueRef, TaskPrInfo } from "../src/github";
import type { CiBlocked } from "../src/prwait";
import { describeProjection, projectWeek, type QuotaView } from "../src/quota";
import { webhookHash, type Job, type State } from "../src/store";

// digest() with every outside read faked (DigestIO): no state folder, network, gh or T3. Each test builds one
// scenario and asserts on the composed markdown.
const NOW = Date.parse("2026-12-03T09:00:00.000Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const URL = "https://hooks.example.test/secret-token";

// The repo's own defaults, with nothing read from this machine.
const cfg = (over: Partial<Config> = {}): Config => ({ ...readConfig(undefined, null, null), owners: ["o", "p"], exclude: [], maxStackedPerRepo: 8, ...over });
const issue = (repo: string, number: number, label: string): IssueRef =>
  ({ repo, number, title: `${label} ${number}`, labels: [label], createdAt: iso(NOW - HOUR), url: `https://github.test/${repo}/issues/${number}` });
const decision = (repo: string, number: number, blocks: number[] = []): Decision =>
  ({ ...issue(repo, number, "agent:decision"), question: `Question ${number}?`, options: ["yes", "no"], recommendation: "A: yes", blocks, urgent: false });
const job = (id: string, over: Partial<Job>): Job => ({
  id, mode: "implement", repo: "o/a", defaultBranch: "main", status: "done", attempt: 1, quotaState: "normal", teamAllowed: false,
  codexReview: true, createdAt: iso(NOW - 5 * HOUR), notes: [], ...over,
});
const recorded = (number: number): Recorded => ({ number, at: iso(NOW - 2 * HOUR), question: `Q${number}`, answer: "A" });
const QUOTA: QuotaView = { state: "normal", maxWorkers: 3, teamAllowed: false, codexReview: true, detail: "test reading", week: { used: 10, resetsAt: NOW + 84 * HOUR, windowSec: 7 * 86_400, budget: 80 } };
/** A pump that ticked 5 minutes ago and left no decision: no pipeline fault, no "last pump decision" line. */
const TICKING = { at: iso(NOW - 5 * 60_000) };

type Scenario = {
  issues?: Record<string, IssueRef[]>; // keyed "owner label"
  /** What the label search and openDecisions throw, when they fail. */
  searchError?: Error;
  decisionsError?: Error;
  decisions?: Decision[];
  pending?: Record<string, Recorded[]>;
  jobs?: Job[];
  status?: Record<string, any>;
  state?: Partial<State>;
  webhook?: string | null;
  paused?: boolean;
  /** Open umbrella PRs by repo; an Error is a lookup that throws it. */
  umbrellas?: Record<string, { number: number; url: string } | Error>;
  /** Agent PRs by "repo#issue"; "fail" is a gh call that failed (taskPr returns undefined then). */
  taskPrs?: Record<string, TaskPrInfo | "fail">;
  ciBlocked?: CiBlocked;
  quota?: QuotaView;
};

/** Every DigestIO member faked from the scenario, recording what was called; nothing falls through to the real IO. */
function fakeIO(s: Scenario) {
  const calls: { search: { scopes: string[]; labels: string[] }[]; umbrella: string[]; saved?: Decision[]; quotaNow?: number; freshNow?: string; taskPr: string[] } = { search: [], umbrella: [], taskPr: [] };
  const io: DigestIO = {
    now: () => NOW,
    listJobs: () => s.jobs ?? [],
    searchOpenIssuesByLabels: (scopes, labels) => {
      calls.search.push({ scopes, labels });
      if (s.searchError) throw s.searchError;
      return new Map(labels.map((l) => [l, scopes.flatMap((o) => s.issues?.[`${o} ${l}`] ?? [])]));
    },
    openDecisions: () => {
      if (s.decisionsError) throw s.decisionsError;
      return s.decisions ?? [];
    },
    saveIndex: (d) => void (calls.saved = d),
    pendingDecisions: () => s.pending ?? {},
    fetchQuota: async (_cfg, nowMs) => ((calls.quotaNow = nowMs), s.quota ?? QUOTA),
    readStatus: () => s.status ?? TICKING,
    loadState: () => ({ repos: {}, plansByDay: {}, ...s.state }) as State,
    readWebhook: () => (s.webhook === undefined ? URL : s.webhook),
    isPaused: () => !!s.paused,
    openUmbrella: (repo) => {
      calls.umbrella.push(repo);
      const pr = s.umbrellas?.[repo];
      if (pr instanceof Error) throw pr;
      return pr as ReturnType<DigestIO["openUmbrella"]>;
    },
    taskPr: (repo, n) => {
      calls.taskPr.push(`${repo}#${n}`);
      const pr = s.taskPrs?.[`${repo}#${n}`];
      return pr === "fail" ? undefined : pr;
    },
    readCiBlocked: () => s.ciBlocked ?? {},
    freshRepoStates: (states, _repos, _cfg, now) => ((calls.freshNow = now?.toISOString()), states),
  };
  return { io, calls };
}

async function run(s: Scenario = {}, c: Config = cfg(), hours?: number) {
  const { io, calls } = fakeIO(s);
  const md = await digest(c, hours, io);
  return { md, lines: md.split("\n"), calls };
}

/** The lines of one "## " section, heading included, up to the next heading. */
function section(lines: string[], heading: string): string[] {
  const start = lines.findIndex((l) => l.startsWith(`## ${heading}`));
  if (start < 0) throw new Error(`no section ${heading}`);
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start, end < 0 ? undefined : end);
}

describe("digest: header and banners", () => {
  test("a quiet day: just the heading, then the sections, with the clock's time", async () => {
    const { lines } = await run();
    expect(lines.slice(0, 3)).toEqual(["# 🤖 Agent digest — 2026-12-03 09:00", "", "## ⚠️ Needs you (0)"]);
    expect(lines.filter((l) => l.startsWith("> "))).toEqual([]);
  });

  test("paused: the pause banner comes first", async () => {
    const { lines } = await run({ paused: true });
    expect(lines.slice(1, 4)).toEqual(["", "> ⏸ **The pipeline is paused.** Run `agentctl resume` to restart it.", ""]);
  });

  test("no webhook URL: the Not configured banner, and no webhook-error banner even with an error recorded", async () => {
    const state = { webhookError: { urlHash: webhookHash(URL), status: 404, message: "hook_not_found", since: iso(NOW - 3 * HOUR), lastAt: iso(NOW - HOUR), count: 4 } };
    const { lines } = await run({ webhook: null, state });
    expect(lines.slice(2, 4)).toEqual(["> ⚠️ **Not configured:** no webhook URL, so no jobs can launch.", ""]);
    expect(lines.some((l) => l.includes("🚨"))).toBe(false);
  });

  test("an active webhook error: the 🚨 banner, after the pause banner", async () => {
    const state = { webhookError: { urlHash: webhookHash(URL), status: 404, message: "hook_not_found", since: iso(NOW - 3 * HOUR), lastAt: iso(NOW - HOUR), count: 4 } };
    const { lines } = await run({ paused: true, state });
    expect(lines[2]).toStartWith("> ⏸ ");
    expect(lines[4]).toStartWith("> 🚨 **The worker webhook is refusing launches:** ");
    expect(lines[4]).toContain("hook_not_found");
    expect(lines[5]).toBe("");
    expect(lines.some((l) => l.includes("Not configured"))).toBe(false);
  });

  test("a webhook error recorded for another URL isn't shown", async () => {
    const state = { webhookError: { urlHash: webhookHash("https://old.example.test/x"), status: 404, message: "hook_not_found", since: iso(NOW - 3 * HOUR), lastAt: iso(NOW - HOUR), count: 4 } };
    const { md } = await run({ state });
    expect(md).not.toContain("🚨");
  });
});

describe("digest: Needs you", () => {
  test("nothing to do: count 0 and '- nothing'", async () => {
    const { lines } = await run();
    expect(section(lines, "⚠️ Needs you")).toEqual(["## ⚠️ Needs you (0)", "- nothing", ""]);
  });

  test("the count is faults + needs-human + local checkouts + CI blocks + stuck stacks, listed in that order", async () => {
    const { lines } = await run({
      status: {}, // no status.json: the pump-not-ticking fault
      issues: {
        "o agent:needs-human": [issue("o/a", 7, "agent:needs-human")],
        "p agent:needs-human": [issue("p/b", 8, "agent:needs-human")],
        "o agent:stacked": [issue("o/c", 20, "agent:stacked"), issue("o/c", 21, "agent:stacked")],
      },
      decisions: [decision("o/a", 9, [7])],
      state: { repos: { "o/d": { localSync: { status: "diverged", detail: "local main has 2 commits origin lacks", at: iso(NOW - HOUR) } } } as State["repos"] },
      ciBlocked: { "o/e": { since: iso(NOW - 3 * HOUR), lastSeen: iso(NOW - HOUR), pr: 5, checks: ["test"] } },
    }, cfg({ maxStackedPerRepo: 2 }));
    expect(section(lines, "⚠️ Needs you")).toEqual([
      "## ⚠️ Needs you (6)",
      "- 🛠 **Pipeline: The pump isn't ticking.** It has no recorded run (no status.json), so no jobs are launched or reaped. Check `systemctl --user status agent-pump.timer` and `~/.agent-workflow/logs/pump.log`.",
      "- [o/a#7](https://github.test/o/a/issues/7) agent:needs-human 7 — waiting on your decision #9 below",
      "- [p/b#8](https://github.test/p/b/issues/8) agent:needs-human 8",
      "- **o/d** local checkout: local main has 2 commits origin lacks — agents skip this repo until it's fixed",
      "- **o/e**: GitHub Actions is refusing to start CI jobs (included minutes or budget used up, or a payment failed). Since 2026-12-03 06:00 UTC, last refused 2026-12-03 08:00 UTC on PR #5: test ([PR #5](https://github.com/o/e/pull/5)). Add or raise an Actions budget at github.com/settings/billing (Budgets and alerts), or wait for the reset on the 1st. Agents verify locally meanwhile.",
      "- **o/c**: the stack is stuck: at the stack cap (2/2), so planning for this repo is paused; no umbrella PR is open. Open the umbrella PR (agentctl stack pr o/c), then review and merge it to resume planning.",
      "",
    ]);
  });

  test("failing ticks: the tick-failing fault with its cause and action, in place of pump-not-ticking", async () => {
    const tickFailure = { since: iso(NOW - HOUR), lastAt: iso(NOW - 600_000), count: 6, error: "gh search issues failed (1): HTTP 403: You have exceeded a secondary rate limit" };
    const { lines } = await run({ status: { at: iso(NOW - HOUR) }, state: { tickFailure } as Partial<State> as State });
    expect(section(lines, "⚠️ Needs you")).toEqual([
      "## ⚠️ Needs you (1)",
      "- 🛠 **Pipeline: The pump's ticks are failing.** 6 tick(s) in a row failed since 2026-12-03 08:00 UTC, the last at 2026-12-03 08:50 UTC: gh search issues failed (1): HTTP 403: You have exceeded a secondary rate limit; meanwhile no jobs are launched. GitHub is rate-limiting the pump's `gh` calls; it retries every tick, and this usually clears within minutes. If it doesn't, check `gh api rate_limit`.",
      "",
    ]);
  });

  test("Codex reviews that keep failing: the codex-review-failing fault, with its cause and action", async () => {
    const codexReview = { lastOkAt: iso(NOW - 48 * HOUR), failure: { since: iso(NOW - HOUR), lastAt: iso(NOW - 600_000), count: 2, exit: 1, viaProxy: true, error: "Error: connection refused (os error 111)" } };
    const { lines } = await run({ status: { at: iso(NOW - 300_000) }, state: { repos: {}, codexReview } as Partial<State> as State });
    expect(section(lines, "⚠️ Needs you")).toEqual([
      "## ⚠️ Needs you (1)",
      "- 🛠 **Pipeline: Codex reviews keep failing.** 2 Codex review(s) in a row failed since 2026-12-03 08:00 UTC, the last at 2026-12-03 08:50 UTC (exit 1, via CLIProxyAPI): Error: connection refused (os error 111); meanwhile workers fall back to a reviewer subagent, so no cross-provider review happens. Check CLIProxyAPI is running; `agentctl doctor` shows its line.",
      "",
    ]);
  });

  test("an owner answer that keeps failing to record: the decision-unrecorded fault, with the decide command", async () => {
    const decisionFailures = { "o/a#9": { since: iso(NOW - HOUR), lastAt: iso(NOW - 600_000), count: 3, error: "can't read o/a#9" } };
    const { lines } = await run({ status: { at: iso(NOW - 300_000) }, state: { repos: {}, decisionFailures } as Partial<State> as State });
    expect(section(lines, "⚠️ Needs you")).toEqual([
      "## ⚠️ Needs you (1)",
      "- 🛠 **Pipeline: Your answer on decision o/a#9 isn't recorded.** 3 attempt(s) to record it failed since 2026-12-03 08:00 UTC, the last at 2026-12-03 08:50 UTC; the pump retries every 30 min, and meanwhile the decision stays open and its repo gets no turn for it. Record it by hand with `agentctl decide o/a#9 \"<your answer>\"` (last error: can't read o/a#9).",
      "",
    ]);
  });

  test("a stuck stack alone counts, and a behind-dirty checkout isn't marked blocking", async () => {
    const { lines } = await run({
      issues: { "o agent:stacked": [issue("o/c", 20, "agent:stacked")] },
      umbrellas: { "o/c": { number: 30, url: "https://github.test/o/c/pull/30", createdAt: iso(NOW - 72 * HOUR) } as { number: number; url: string } },
      state: { repos: { "o/d": { localSync: { status: "behind-dirty", detail: "behind 1, uncommitted changes", at: iso(NOW - HOUR) } } } as State["repos"] },
    });
    expect(section(lines, "⚠️ Needs you")).toEqual([
      "## ⚠️ Needs you (2)",
      "- **o/d** local checkout: behind 1, uncommitted changes",
      "- **o/c**: [umbrella PR #30](https://github.test/o/c/pull/30) is stuck: open 3 days. Review and merge umbrella PR #30 to land them.",
      "",
    ]);
  });

  test("searches every owner for all three labels in one request, and the stored repo states are rechecked at the digest's clock", async () => {
    const { calls } = await run();
    expect(calls.search).toEqual([{ scopes: ["o", "p"], labels: ["agent:needs-human", "agent:review", "agent:stacked"] }]);
    expect(calls.freshNow).toBe(iso(NOW));
    expect(calls.quotaNow).toBe(NOW);
  });
});

describe("digest: decisions", () => {
  test("the open decisions are rendered after Needs you, and saved to the index", async () => {
    const decisions = [decision("o/a", 9)];
    const { lines, calls } = await run({ decisions });
    const s = section(lines, "❓ Decisions for you");
    expect(s[0]).toBe("## ❓ Decisions for you (1)");
    expect(s).toContain("1. **Question 9?** ([#9](https://github.test/o/a/issues/9))");
    expect(calls.saved).toBe(decisions);
    expect(lines.indexOf(s[0])).toBeGreaterThan(lines.findIndex((l) => l.startsWith("## ⚠️ Needs you")));
  });

  test("answers agents are acting on go just before the decisions block's trailing blank line, leaving out excluded repos", async () => {
    const { lines } = await run({
      decisions: [decision("o/a", 9)],
      pending: { "o/a": [recorded(3), recorded(4)], "o/x": [recorded(5)], "p/b": [recorded(6)] },
    }, cfg({ exclude: ["O/X"] }));
    const s = section(lines, "❓ Decisions for you");
    expect(s.slice(-3)).toEqual([
      "   - _Agent suggests:_ A: yes",
      "_Agents are acting on 3 answer(s) you already gave: a (#3, #4); b (#6)._",
      "",
    ]);
  });

  test("with no open decisions the pending line follows '- nothing to decide'", async () => {
    const { lines } = await run({ pending: { "o/a": [recorded(3)] } });
    expect(section(lines, "❓ Decisions for you")).toEqual([
      "## ❓ Decisions for you (0)",
      "- nothing to decide",
      "_Agents are acting on 1 answer(s) you already gave: a (#3)._",
      "",
    ]);
  });

  test("no pending line when every pending answer is in an excluded repo", async () => {
    const { md } = await run({ pending: { "o/x": [recorded(5)] } }, cfg({ exclude: ["o/x"] }));
    expect(md).not.toContain("Agents are acting on");
  });
});

describe("digest: Ready for your review", () => {
  test("nothing: '- nothing'", async () => {
    const { lines } = await run();
    expect(section(lines, "👀 Ready for your review")).toEqual(["## 👀 Ready for your review", "- nothing", ""]);
  });

  test("umbrellas with and without an open PR, then agent:review PRs", async () => {
    const { lines } = await run({
      issues: {
        "o agent:stacked": [issue("o/c", 20, "agent:stacked"), issue("o/b", 21, "agent:stacked"), issue("o/b", 22, "agent:stacked")],
        "p agent:review": [issue("p/r", 40, "agent:review")],
      },
      umbrellas: { "o/c": { number: 30, url: "https://github.test/o/c/pull/30" } },
    });
    expect(section(lines, "👀 Ready for your review")).toEqual([
      "## 👀 Ready for your review",
      "- **o/b**: 2 stacked improvement(s) (umbrella PR not open yet)",
      "- **o/c**: [1 stacked improvement(s)](https://github.test/o/c/pull/30) — merge to land them",
      "- [p/r#40](https://github.test/p/r/issues/40) agent:review 40 — agent PR waiting for you",
      "",
    ]);
  });
});

describe("digest: Ready for your review leaves out queued follow-ups", () => {
  test("an agent:ready + agent:review issue (sent back for changes) isn't an agent PR waiting for you; a plain agent:review one is", async () => {
    const { lines } = await run({
      issues: { "p agent:review": [{ ...issue("p/r", 41, "agent:review"), labels: ["agent:ready", "agent:review"] }, issue("p/r", 40, "agent:review")] },
    });
    expect(section(lines, "👀 Ready for your review")).toEqual([
      "## 👀 Ready for your review",
      "- [p/r#40](https://github.test/p/r/issues/40) agent:review 40 — agent PR waiting for you",
      "",
    ]);
  });
});

describe("digest: a review issue whose agent PR was closed or merged (#115)", () => {
  const review = (n: number) => ({ issues: { "p agent:review": [issue("p/r", n, "agent:review")] } });
  const pr = (number: number, state: TaskPrInfo["state"]): TaskPrInfo => ({ number, url: `https://github.test/p/r/pull/${number}`, state });

  test("closed without merging: says so, links the PR, and says what to do with the issue instead of review and merge", async () => {
    const { lines, calls } = await run({ ...review(40), taskPrs: { "p/r#40": pr(41, "CLOSED") } });
    expect(section(lines, "👀 Ready for your review")).toEqual([
      "## 👀 Ready for your review",
      "- [p/r#40](https://github.test/p/r/issues/40) agent:review 40 — Its agent [PR #41](https://github.test/p/r/pull/41) was closed without merging. Close the issue if you don't want it, or comment what to change and add agent:ready again for another attempt.",
      "",
    ]);
    expect(calls.taskPr).toEqual(["p/r#40"]);
  });

  test("merged with the issue still open: says so and asks to close the issue", async () => {
    const { lines } = await run({ ...review(40), taskPrs: { "p/r#40": pr(41, "MERGED") } });
    expect(section(lines, "👀 Ready for your review")[1]).toBe(
      "- [p/r#40](https://github.test/p/r/issues/40) agent:review 40 — Its agent [PR #41](https://github.test/p/r/pull/41) was merged. Close the issue (the PR didn't close it).");
  });

  test("open: the line links the PR itself", async () => {
    const { lines } = await run({ ...review(40), taskPrs: { "p/r#40": pr(41, "OPEN") } });
    expect(section(lines, "👀 Ready for your review")[1]).toBe(
      "- [p/r#40](https://github.test/p/r/issues/40) agent:review 40 — agent [PR #41](https://github.test/p/r/pull/41) waiting for you");
  });

  test("no PR found, or the lookup failed: the line is exactly today's", async () => {
    for (const taskPrs of [{}, { "p/r#40": "fail" }] as Scenario["taskPrs"][]) {
      const { lines } = await run({ ...review(40), taskPrs });
      expect(section(lines, "👀 Ready for your review")[1]).toBe("- [p/r#40](https://github.test/p/r/issues/40) agent:review 40 — agent PR waiting for you");
    }
  });

  test("a queued follow-up isn't looked up or listed", async () => {
    const { lines, calls } = await run({
      issues: { "p agent:review": [{ ...issue("p/r", 41, "agent:review"), labels: ["agent:ready", "agent:review"] }] },
      taskPrs: { "p/r#41": pr(42, "CLOSED") },
    });
    expect(section(lines, "👀 Ready for your review")).toEqual(["## 👀 Ready for your review", "- nothing", ""]);
    expect(calls.taskPr).toEqual([]);
  });
});

describe("digest: GitHub can't be read (#127)", () => {
  const LOGIN = "gh search issues --owner o failed (4): To get started with GitHub CLI, please run:  gh auth login";
  const CLOSING = "**Today:** get GitHub readable again first: check `gh auth status` (an outage or a rate limit passes on its own), then run `agentctl digest` again. This digest can't tell whether anything else needs you.";
  const CLOSING_LISTED = CLOSING.replace("again. This", 'again. Then see what is listed under "Needs you" above. This');
  /** Local facts for every section that doesn't need GitHub, plus GitHub lists that must not show up half-read. */
  const local: Scenario = {
    issues: { "o agent:needs-human": [issue("o/a", 7, "agent:needs-human")], "o agent:stacked": [issue("o/c", 20, "agent:stacked")], "p agent:review": [issue("p/r", 40, "agent:review")] },
    decisions: [decision("o/a", 9)],
    pending: { "o/a": [recorded(3)] },
    status: { at: iso(NOW - HOUR), decision: "launched 1 job(s)" },
    state: {
      tickFailure: { since: iso(NOW - 5 * HOUR), lastAt: iso(NOW - 600_000), count: 30, error: "gh api graphql failed (4): not logged in" },
      repos: { "o/d": { localSync: { status: "diverged", detail: "local main has 2 commits origin lacks", at: iso(NOW - HOUR) } } } as State["repos"],
    },
    ciBlocked: { "o/e": { since: iso(NOW - 3 * HOUR), lastSeen: iso(NOW - HOUR), pr: 5, checks: ["test"] } },
    jobs: [job("f", { status: "failed", issue: 32, finishedAt: iso(NOW - HOUR), summary: "boom" }), job("r", { status: "running", issue: 34 })],
  };

  for (const [what, failure] of Object.entries({ "the label search": { searchError: new Error(LOGIN) }, "openDecisions": { decisionsError: new Error(LOGIN) } })) {
    test(`${what} throws: the notice with the cause, every fault and local hold, and no section that claims to be empty`, async () => {
      const { lines, md, calls } = await run({ ...local, ...failure });
      expect(lines.slice(0, 4)).toEqual([
        "# 🤖 Agent digest — 2026-12-03 09:00",
        "",
        "> ⚠️ **GitHub couldn't be read, so this digest is incomplete, not an all-clear:** gh search issues --owner o failed (4): To get started with GitHub CLI, please run: gh auth login. Issues waiting on you, decisions and PRs to review are missing below. Check `gh auth status`, then run `agentctl digest` again.",
        "",
      ]);
      const needs = section(lines, "⚠️ Needs you");
      expect(needs[0]).toBe("## ⚠️ Needs you (at least 3)");
      expect(needs[1]).toStartWith("- 🛠 **Pipeline: The pump's ticks are failing.** 30 tick(s) in a row failed");
      expect(needs[2]).toBe("- **o/d** local checkout: local main has 2 commits origin lacks — agents skip this repo until it's fixed");
      expect(needs[3]).toStartWith("- **o/e**: GitHub Actions is refusing to start CI jobs");
      expect(needs.slice(4)).toEqual(["- Blocked issues and stuck stacks couldn't be read from GitHub.", ""]);
      expect(section(lines, "❓ Decisions for you")).toEqual([
        "## ❓ Decisions for you (unknown)",
        "- Open decisions couldn't be read from GitHub. To answer one anyway, name its issue, e.g. `owner/resume#7: B`: a bare number means the last list `agentctl` printed, and running it again can renumber.",
        "_Agents are acting on 1 answer(s) you already gave: a (#3)._",
        "",
      ]);
      expect(section(lines, "👀 Ready for your review")).toEqual(["## 👀 Ready for your review", "- Stacked improvements and agent PRs couldn't be read from GitHub.", ""]);
      expect(md).not.toContain("nothing");
      // Everything from here on is what a digest that read GitHub shows, then the closing line.
      const healthy = (await run(local)).lines;
      for (const h of ["Last 24h", "Running now"]) expect(section(lines, h)).toEqual(section(healthy, h));
      expect(section(lines, "Capacity")).toEqual([...section(healthy, "Capacity"), "", CLOSING_LISTED]);
      expect("saved" in calls).toBe(false);
      expect(calls.umbrella).toEqual([]);
    });
  }

  test("with no fault or local hold, Needs you doesn't count zero", async () => {
    const { lines } = await run({ searchError: new Error(LOGIN) });
    expect(section(lines, "⚠️ Needs you")).toEqual(["## ⚠️ Needs you (unknown)", "- Blocked issues and stuck stacks couldn't be read from GitHub.", ""]);
  });

  test("the last line is the closing line, pointing to Needs you only when a fault or a hold is listed there (#131)", async () => {
    const searchError = new Error(LOGIN);
    const closing = async (s: Scenario) => (await run({ ...s, searchError })).lines.slice(-2);
    expect(await closing({})).toEqual(["", CLOSING]);
    expect(await closing({ status: { at: iso(NOW - HOUR) } })).toEqual(["", CLOSING_LISTED]); // a fault: the pump isn't ticking
    expect(await closing({ ciBlocked: local.ciBlocked })).toEqual(["", CLOSING_LISTED]); // a local hold
    for (const line of [CLOSING, CLOSING_LISTED]) expect(line).not.toContain("Nothing needs you");
  });

  test("a digest that read GitHub has no closing line of its own, even when one umbrella lookup failed (#131)", async () => {
    const umbrellas = { "o/c": new Error("gh pr list failed (1): HTTP 502") };
    for (const s of [{}, local, { ...local, umbrellas }]) {
      const { lines, md } = await run(s);
      expect(md).not.toContain(CLOSING_MARK);
      expect(lines.at(-1)).toStartWith("- ");
    }
  });

  test("the digest prompt names the closing line's marker, and covers a partly read digest and a failed command (#131)", () => {
    const prompt = readFileSync(join(import.meta.dir, "..", "t3", "digest-prompt.md"), "utf8");
    expect(CLOSING.startsWith(`${CLOSING_MARK} `)).toBe(true);
    expect(prompt).toContain(`ends with a line starting with \`${CLOSING_MARK}\``);
    expect(prompt).toContain("Never write 'Nothing needs you today.' when the digest says something couldn't be read");
    expect(prompt).toContain("If `agentctl digest` fails");
  });

  test("the notice comes after the pause banner, and keeps excluded repos' holds out", async () => {
    const { lines, md } = await run({ ...local, paused: true, searchError: new Error(LOGIN) }, cfg({ exclude: ["O/D"] }));
    expect(lines[2]).toStartWith("> ⏸ ");
    expect(lines[4]).toStartWith("> ⚠️ **GitHub couldn't be read");
    expect(md).not.toContain("o/d");
  });

  test("the cause is one line without URLs or tokens, for a failed search and a failed umbrella lookup", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const err = new Error(`HTTP 401: Bad credentials (https://api.example.test/graphql?x=1) Authorization: Bearer ${token}\nsecond line`);
    const search = (await run({ searchError: err })).md;
    const umbrella = (await run({ issues: { "o agent:stacked": [issue("o/c", 20, "agent:stacked")] }, umbrellas: { "o/c": err } })).md;
    for (const md of [search, umbrella]) {
      expect(md).toContain("HTTP 401: Bad credentials");
      for (const leak of ["https://", token, "second line"]) expect(md).not.toContain(leak);
    }
  });
});

describe("digest: one umbrella lookup fails (#127)", () => {
  const stacked = { "o agent:stacked": [issue("o/b", 21, "agent:stacked"), issue("o/b", 22, "agent:stacked"), issue("o/c", 20, "agent:stacked")] };
  const umbrellas = { "o/b": new Error("gh pr list failed (1): HTTP 502"), "o/c": { number: 30, url: "https://github.test/o/c/pull/30" } };

  test("only that repo's line changes: it says the lookup failed, not that no PR is open", async () => {
    const decisions = [decision("o/a", 9)];
    const { lines, md, calls } = await run({ issues: stacked, umbrellas, decisions });
    expect(section(lines, "👀 Ready for your review")).toEqual([
      "## 👀 Ready for your review",
      "- **o/b**: 2 stacked improvement(s) (couldn't look up the umbrella PR: gh pr list failed (1): HTTP 502)",
      "- **o/c**: [1 stacked improvement(s)](https://github.test/o/c/pull/30) — merge to land them",
      "",
    ]);
    expect(section(lines, "⚠️ Needs you")).toEqual(["## ⚠️ Needs you (0)", "- nothing", ""]);
    expect(md).not.toContain("GitHub couldn't be read");
    expect(calls.saved).toBe(decisions);
  });

  test("at the stack cap it is still listed as stuck, without asking to open an umbrella PR", async () => {
    const { lines, md } = await run({ issues: stacked, umbrellas }, cfg({ maxStackedPerRepo: 2 }));
    expect(section(lines, "⚠️ Needs you")).toEqual([
      "## ⚠️ Needs you (1)",
      "- **o/b**: the stack is stuck: at the stack cap (2/2), so planning for this repo is paused; its umbrella PR couldn't be looked up. Look for the umbrella PR at github.com/o/b/pulls, then review and merge it to resume planning.",
      "",
    ]);
    expect(md).not.toContain("Open the umbrella PR");
    expect(md).not.toContain("no umbrella PR is open");
  });
});

describe("digest: Last Nh", () => {
  const jobs = [
    job("j1", { status: "done", issue: 31, finishedAt: iso(NOW - HOUR), summary: "stacked: thing" }),
    job("j2", { mode: "plan", status: "done", filedIssue: 40, filedIssues: [40, 41], finishedAt: iso(NOW - 2 * HOUR), summary: "filed two" }),
    job("j3", { mode: "plan", repo: "o/b", status: "blocked", filedIssue: 42, finishedAt: iso(NOW - 3 * HOUR), summary: "filed one" }),
    job("j4", { status: "failed", issue: 32, finishedAt: iso(NOW - 4 * HOUR) }),
    job("j5", { status: "stalled", issue: 33, finishedAt: iso(NOW - 5 * HOUR), summary: "no heartbeat" }),
    job("old", { status: "done", issue: 30, finishedAt: iso(NOW - 25 * HOUR), summary: "yesterday" }),
    job("live", { status: "running", issue: 34 }),
  ];

  test("counts in the header; jobs that didn't finish come first, newest first, with icon, repo, #issue or → filed, and no dangling ': '", async () => {
    const { lines } = await run({ jobs });
    expect(section(lines, "Last 24h")).toEqual([
      "## Last 24h (5 job(s) finished: 2 done, 3 didn't finish)",
      "**Didn't finish** (3)",
      "- ⛔ plan **o/b** → filed #42: filed one",
      "- ❌ implement **o/a**#32",
      "- 💤 implement **o/a**#33: no heartbeat",
      "**o/a** (2 done)",
      "- ✅ implement #31: stacked: thing",
      "- ✅ plan → filed #40, #41: filed two",
      "",
    ]);
  });

  test("the window follows the hours argument", async () => {
    const { lines } = await run({ jobs }, cfg(), 2);
    expect(section(lines, "Last 2h")).toEqual([
      "## Last 2h (2 job(s) finished: 2 done, 0 didn't finish)",
      "**o/a** (2 done)",
      "- ✅ implement #31: stacked: thing",
      "- ✅ plan → filed #40, #41: filed two",
      "",
    ]);
  });

  test("none: '- no jobs finished'", async () => {
    const { lines } = await run({ jobs: [jobs[5]] });
    expect(section(lines, "Last 24h")).toEqual(["## Last 24h (0 job(s) finished)", "- no jobs finished", ""]);
  });

  test("a job that didn't finish is marked (retried: done) only when a later job for the same repo and issue finished done in the window", async () => {
    const { lines } = await run({
      jobs: [
        job("f1", { status: "failed", issue: 1, finishedAt: iso(NOW - 6 * HOUR), summary: "proxy down" }),
        job("d1", { status: "done", issue: 1, attempt: 2, finishedAt: iso(NOW - 5 * HOUR), summary: "stacked: one" }),
        job("f2", { status: "stalled", issue: 2, finishedAt: iso(NOW - 4 * HOUR) }), // done #2 came earlier: no
        job("d2", { status: "done", issue: 2, finishedAt: iso(NOW - 7 * HOUR), summary: "stacked: two" }),
        job("f3", { status: "blocked", issue: 3, finishedAt: iso(NOW - 3 * HOUR), summary: "question" }), // later done is another repo's #3, and #4: no
        job("d3", { status: "done", repo: "o/b", issue: 3, finishedAt: iso(NOW - 2 * HOUR), summary: "b three" }),
        job("d4", { status: "done", issue: 4, finishedAt: iso(NOW - 2 * HOUR), summary: "four" }),
        job("f5", { status: "failed", issue: 5, finishedAt: iso(NOW - 26 * HOUR) }), // outside the window, so not listed
        job("f6", { status: "failed", issue: 6, finishedAt: iso(NOW - 8 * HOUR) }), // its done retry is a blocked one: no
        job("b6", { status: "blocked", issue: 6, attempt: 2, finishedAt: iso(NOW - 7 * HOUR) }),
        job("p1", { mode: "plan", status: "blocked", finishedAt: iso(NOW - 9 * HOUR), summary: "council down" }), // a later done plan turn in o/a
        job("p2", { mode: "plan", status: "done", filedIssue: 9, finishedAt: iso(NOW - HOUR), summary: "filed nine" }),
        job("p3", { mode: "plan", repo: "o/b", status: "failed", finishedAt: iso(NOW - 9 * HOUR) }), // o/b had no done plan turn
      ],
    });
    expect(section(lines, "Last 24h").filter((l) => !l.startsWith("- ✅") && !l.startsWith("**o/"))).toEqual([
      "## Last 24h (12 job(s) finished: 5 done, 7 didn't finish)",
      "**Didn't finish** (7)",
      "- ⛔ implement **o/a**#3: question",
      "- 💤 implement **o/a**#2",
      "- ❌ implement **o/a**#1: proxy down (retried: done)",
      "- ⛔ implement **o/a**#6",
      "- ❌ implement **o/a**#6",
      "- ⛔ plan **o/a**: council down (retried: done)",
      "- ❌ plan **o/b**",
      "",
    ]);
  });

  test("a plan's filed issue whose implement or task job also finished done shows as one line, with that job's summary", async () => {
    const { lines } = await run({
      jobs: [
        // filed 40 and 41; only 40 was implemented, so the plan line keeps 41
        job("p1", { mode: "plan", filedIssue: 40, filedIssues: [40, 41], finishedAt: iso(NOW - 6 * HOUR), summary: "filed two" }),
        job("i40", { issue: 40, finishedAt: iso(NOW - 5 * HOUR), summary: "stacked: forty" }),
        // filed 50, implemented: the plan line goes
        job("p2", { mode: "plan", filedIssue: 50, finishedAt: iso(NOW - 4 * HOUR), summary: "filed fifty" }),
        job("i50", { issue: 50, finishedAt: iso(NOW - 3 * HOUR), summary: "stacked: fifty" }),
        // filed 60, whose implement job didn't finish: the plan line stays, and the job is listed above
        job("p3", { mode: "plan", filedIssue: 60, finishedAt: iso(NOW - 4.5 * HOUR), summary: "filed sixty" }),
        job("i60", { issue: 60, status: "blocked", finishedAt: iso(NOW - 3.5 * HOUR), summary: "handed back" }),
        // task jobs follow the same rule
        job("p4", { mode: "plan", filedIssue: 70, finishedAt: iso(NOW - 2.5 * HOUR), summary: "filed seventy" }),
        job("t70", { mode: "task", issue: 70, finishedAt: iso(NOW - 2 * HOUR), summary: "done: seventy" }),
        // an implement job with no plan in the window, a task job with none, and a plan turn that filed nothing
        job("i31", { issue: 31, finishedAt: iso(NOW - HOUR) }),
        job("t12", { mode: "task", issue: 12, finishedAt: iso(NOW - 1.5 * HOUR), summary: "answered" }),
        job("p5", { mode: "plan", finishedAt: iso(NOW - 0.5 * HOUR), summary: "nothing feasible" }),
        // the plan that filed 80 finished before the window: #80's implement job keeps its own line
        job("p6", { mode: "plan", filedIssue: 80, finishedAt: iso(NOW - 30 * HOUR), summary: "filed eighty" }),
        job("i80", { issue: 80, finishedAt: iso(NOW - 7 * HOUR), summary: "stacked: eighty" }),
      ],
    });
    expect(section(lines, "Last 24h")).toEqual([
      "## Last 24h (12 job(s) finished: 11 done, 1 didn't finish)",
      "**Didn't finish** (1)",
      "- ⛔ implement **o/a**#60: handed back",
      "**o/a** (11 done)",
      "- ✅ plan: nothing feasible",
      "- ✅ implement #31",
      "- ✅ task #12: answered",
      "- ✅ #70: done: seventy",
      "- ✅ #50: stacked: fifty",
      "- ✅ plan → filed #60: filed sixty",
      "- ✅ #40: stacked: forty",
      "- ✅ plan → filed #41: filed two",
      "- ✅ implement #80: stacked: eighty",
      "",
    ]);
  });

  test("done jobs are grouped per repo with its done count, repos ordered by their newest done job", async () => {
    const { lines } = await run({
      jobs: [
        job("a1", { repo: "o/a", issue: 1, finishedAt: iso(NOW - 5 * HOUR), summary: "a one" }),
        job("b1", { repo: "o/b", issue: 1, finishedAt: iso(NOW - 6 * HOUR), summary: "b one" }),
        job("b2", { repo: "o/b", issue: 2, finishedAt: iso(NOW - 2 * HOUR), summary: "b two" }),
        job("c1", { repo: "p/c", issue: 1, finishedAt: iso(NOW - 3 * HOUR), summary: "c one" }),
        job("a2", { repo: "o/a", issue: 2, finishedAt: iso(NOW - 4 * HOUR), summary: "a two" }),
        // a newer job that didn't finish doesn't move its repo up
        job("cx", { repo: "p/c", issue: 9, status: "failed", finishedAt: iso(NOW - HOUR), summary: "boom" }),
      ],
    });
    expect(section(lines, "Last 24h")).toEqual([
      "## Last 24h (6 job(s) finished: 5 done, 1 didn't finish)",
      "**Didn't finish** (1)",
      "- ❌ implement **p/c**#9: boom",
      "**o/b** (2 done)",
      "- ✅ implement #2: b two",
      "- ✅ implement #1: b one",
      "**p/c** (1 done)",
      "- ✅ implement #1: c one",
      "**o/a** (2 done)",
      "- ✅ implement #2: a two",
      "- ✅ implement #1: a one",
      "",
    ]);
  });
});

describe("digest: Running now", () => {
  test("only launched and running jobs", async () => {
    const { lines } = await run({
      jobs: [
        job("r", { status: "running", issue: 34, createdAt: "2026-12-03T08:15:00.000Z" }),
        job("l", { mode: "plan", repo: "o/b", status: "launched", createdAt: "2026-12-03T08:50:00.000Z" }),
        job("d", { status: "done", issue: 35, finishedAt: iso(NOW - HOUR) }),
        job("b", { status: "blocked", issue: 36, finishedAt: iso(NOW - HOUR) }),
      ],
    });
    expect(section(lines, "Running now")).toEqual([
      "## Running now (2)",
      "- 🏃 implement **o/a**#34 (started 08:15 UTC)",
      "- 🚀 plan **o/b** (started 08:50 UTC)",
      "",
    ]);
  });

  test("none: '- idle'", async () => {
    const { lines } = await run({ jobs: [job("d", { status: "done", finishedAt: iso(NOW - HOUR) })] });
    expect(section(lines, "Running now")).toEqual(["## Running now (0)", "- idle", ""]);
  });
});

describe("digest: Capacity", () => {
  test("the quota line and the weekly projection, and no pump-decision line when status has none", async () => {
    const { lines, md } = await run();
    expect(section(lines, "Capacity")).toEqual([
      "## Capacity",
      "- Quota: **normal** — test reading",
      `- Weekly projection: ${describeProjection(projectWeek(QUOTA, NOW), 80)}`,
    ]);
    expect(md.endsWith(`budget 80%) → new improvement ideas allowed`)).toBe(true);
  });

  test("the last pump decision, at its UTC time, closes the digest", async () => {
    const { lines } = await run({ status: { ...TICKING, decision: "launched 1 job(s)" } });
    expect(lines.at(-1)).toBe("- Last pump decision (08:55 UTC): launched 1 job(s)");
  });

  test("no week reading: the projection says why", async () => {
    const { lines } = await run({ quota: { ...QUOTA, state: "unknown", detail: "dashboard down", week: undefined } });
    expect(section(lines, "Capacity").slice(1)).toEqual([
      "- Quota: **unknown** — dashboard down",
      "- Weekly projection: no fresh quota reading (dashboard down) → no new improvement ideas; filed issues continue",
    ]);
  });
});

describe("digest: the T3 worktree prune line", () => {
  const prune = (...runs: Partial<NonNullable<NonNullable<State["t3Prune"]>["runs"]>[number]>[]): Partial<State> => ({
    t3Prune: { lastRunAt: runs.at(-1)?.at, runs: runs.map((r) => ({ at: iso(NOW - HOUR), removed: 0, failed: 0, left: 0, ...r })) },
  });
  const pruneLine = (lines: string[]) => section(lines, "Capacity").filter((l) => l.startsWith("- T3 worktrees"));

  test("sums the removals of the runs in the window; what is left comes from the latest run; it sits before the pump decision", async () => {
    const state = prune({ at: iso(NOW - 30 * HOUR), removed: 9, left: 95 }, { at: iso(NOW - 13 * HOUR), removed: 20, left: 75 }, { at: iso(NOW - HOUR), removed: 4, left: 71 });
    const { lines } = await run({ state, status: { ...TICKING, decision: "idle" } });
    expect(pruneLine(lines)).toEqual(["- T3 worktrees: pruned 24 in the last 24h, 71 left"]);
    expect(lines.at(-2)).toBe("- T3 worktrees: pruned 24 in the last 24h, 71 left");
  });

  test("uses the digest's own window", async () => {
    const state = prune({ at: iso(NOW - 30 * HOUR), removed: 9, left: 95 }, { at: iso(NOW - HOUR), removed: 4, left: 71 });
    const { lines } = await run({ state }, cfg(), 48);
    expect(pruneLine(lines)).toEqual(["- T3 worktrees: pruned 13 in the last 48h, 71 left"]);
  });

  test("says when worktrees couldn't be removed, and when T3's state was unreadable", async () => {
    expect(pruneLine((await run({ state: prune({ removed: 3, failed: 2, left: 40 }) })).lines))
      .toEqual(["- T3 worktrees: pruned 3 in the last 24h, 40 left; 2 couldn't be removed (see agentctl t3-worktrees)"]);
    expect(pruneLine((await run({ state: prune({ left: 40, unreadable: "statev2.sqlite not found" }) })).lines))
      .toEqual(["- T3 worktrees: pruned 0 in the last 24h, 40 left; T3 thread state unreadable, so cleanup is off"]);
    expect(pruneLine((await run({ state: prune({ removed: 2 }, { at: iso(NOW - 10 * 60_000), error: "git: spawn failed" }) })).lines))
      .toEqual(["- T3 worktrees: pruned 2 in the last 24h; the last run failed (git: spawn failed; see pump.log)"]);
    expect(pruneLine((await run({ state: prune({ removed: 9, left: 30, deferred: 4 }) })).lines))
      .toEqual(["- T3 worktrees: pruned 9 in the last 24h, 30 left; 4 left for the next run (out of time)"]);
  });

  test("no line when nothing ran in the window, or when the prune is off", async () => {
    expect(pruneLine((await run()).lines)).toEqual([]);
    expect(pruneLine((await run({ state: prune({ at: iso(NOW - 25 * HOUR), removed: 5 }) })).lines)).toEqual([]);
    expect(pruneLine((await run({ state: prune({ removed: 5 }) }, cfg({ t3WorktreePrune: false }))).lines)).toEqual([]);
  });
});

describe("digest: section order", () => {
  test("Needs you, decisions, review, last Nh, running, capacity", async () => {
    const { lines } = await run({ paused: true, status: {}, decisions: [decision("o/a", 9)] });
    expect(lines.filter((l) => l.startsWith("#"))).toEqual([
      "# 🤖 Agent digest — 2026-12-03 09:00",
      "## ⚠️ Needs you (1)",
      "## ❓ Decisions for you (1)",
      "## 👀 Ready for your review",
      "## Last 24h (0 job(s) finished)",
      "## Running now (0)",
      "## Capacity",
    ]);
  });
});

describe("digest: the window since the last one (#145)", () => {
  const state = (hoursAgo: number, over: Partial<State> = {}): Partial<State> => ({ digest: { lastAt: iso(NOW - hoursAgo * HOUR) }, ...over });
  const ended = (hoursAgo: number, over: Partial<Job> = {}) => job(`20261201-0000-implement-a-9-${hoursAgo}`, { issue: 9, status: "blocked", finishedAt: iso(NOW - hoursAgo * HOUR), summary: `ended ${hoursAgo}h ago`, ...over });
  const coverage = (lines: string[]) => lines.filter((l) => l.includes("Covers the last"));

  test("last digest 48h ago: a job that ended blocked 34h ago is listed, and a line at the top names the last digest", async () => {
    const { lines } = await run({ state: state(48), jobs: [ended(34), ended(49)] });
    expect(section(lines, "Last")).toEqual(["## Last 48h (1 job(s) finished: 0 done, 1 didn't finish)", "**Didn't finish** (1)", "- ⛔ implement **o/a**#9: ended 34h ago", ""]);
    expect(lines.slice(1, 5)).toEqual(["", "> 🕘 Covers the last 48h: there was no digest since 2026-12-01 09:00 UTC.", "", "## ⚠️ Needs you (0)"]);
  });

  test("the stall and launch faults and the prune line use the same window", async () => {
    const stalls = [40, 30].map((h) => ended(h, { status: "stalled", startedAt: iso(NOW - (h + 1) * HOUR) }));
    const failed = [44, 43, 42].map((h) => ended(h, { repo: "o/b", status: "failed", createdAt: iso(NOW - h * HOUR), launchFailed: true, labelStepFailed: "edit", summary: "launch failed: gh down" }));
    const t3Prune = { lastRunAt: iso(NOW - HOUR), runs: [{ at: iso(NOW - 40 * HOUR), removed: 2, failed: 0, left: 5 }, { at: iso(NOW - HOUR), removed: 1, failed: 0, left: 4 }] };
    const { md } = await run({ state: state(48, { t3Prune }), jobs: [...stalls, ...failed] });
    expect(md).toContain("2 jobs stalled in the last 48h");
    expect(md).toContain("Launches in o/b keep failing on GitHub labels");
    expect(md).toContain("pruned 3 in the last 48h, 4 left");
  });

  test("last digest 2h ago: 24h, no coverage line", async () => {
    const { lines } = await run({ state: state(2), jobs: [ended(23), ended(25)] });
    expect(section(lines, "Last")[0]).toBe("## Last 24h (1 job(s) finished: 0 done, 1 didn't finish)");
    expect(coverage(lines)).toEqual([]);
  });

  test("a digest some minutes later than the day before covers those minutes too, and still reads as a normal day", async () => {
    const { lines } = await run({ state: state(24.4), jobs: [ended(24.3), ended(24.5)] });
    expect(section(lines, "Last")[0]).toBe("## Last 24h (1 job(s) finished: 0 done, 1 didn't finish)");
    expect(coverage(lines)).toEqual([]);
  });

  test("last digest 30 days ago: 7 days, and the line claims no more", async () => {
    const { lines } = await run({ state: state(30 * 24), jobs: [ended(167), ended(169)] });
    expect(section(lines, "Last")[0]).toBe("## Last 168h (1 job(s) finished: 0 done, 1 didn't finish)");
    expect(coverage(lines)).toEqual(["> 🕘 Covers the last 168h, the most a digest goes back: there was no digest since 2026-11-03 09:00 UTC, so anything older isn't listed."]);
  });

  test("a missing, malformed or future time gives 24h", async () => {
    for (const digest of [undefined, {}, null, "x", { lastAt: "yesterday-ish" }, { lastAt: 5 }, { lastAt: null }, { lastAt: iso(NOW + HOUR) }, { trackedSince: iso(NOW - 50 * HOUR) }]) {
      const { lines } = await run({ state: { digest } as any, jobs: [ended(23), ended(25)] });
      expect(section(lines, "Last")[0]).toBe("## Last 24h (1 job(s) finished: 0 done, 1 didn't finish)");
      expect(coverage(lines)).toEqual([]);
    }
  });

  test("an explicit window is taken as given, without the line", async () => {
    const { lines } = await run({ state: state(48), jobs: [ended(5), ended(34)] }, cfg(), 6);
    expect(section(lines, "Last")[0]).toBe("## Last 6h (1 job(s) finished: 0 done, 1 didn't finish)");
    expect(coverage(lines)).toEqual([]);
  });

  test("a T3 schedule that doesn't match the repo is listed under Needs you (#147)", async () => {
    const { lines } = await run({ state: { t3Schedules: { "Agent digest": { "outdated prompt": iso(NOW - HOUR) } } } });
    expect(lines).toContain("## ⚠️ Needs you (1)");
    expect(lines.find((l) => l.includes("Agent digest (outdated prompt)"))).toStartWith("- ⚠️ **Pipeline: T3's schedules don't match the repo");
  });

  test("digest-overdue is never in the digest itself, with or without --hours", async () => {
    for (const s of [state(48), { digest: { trackedSince: iso(NOW - 48 * HOUR) } }])
      for (const h of [undefined, 24]) expect((await run({ state: s }, cfg(), h)).lines).toContain("## ⚠️ Needs you (0)");
  });
});

describe("runDigest: recording the digest (#145)", () => {
  async function runIt(hours?: number, over: { updateState?: () => never; searchError?: Error; quotaError?: Error; saved?: State["digest"] } = {}) {
    const events: string[] = [];
    const st = { repos: {}, plansByDay: {}, digest: over.saved ?? { trackedSince: iso(NOW - 50 * HOUR) } } as State;
    const { io } = fakeIO({ searchError: over.searchError });
    let clock = NOW;
    await runDigest(cfg(), hours, {
      ...io,
      // The clock moves on while the digest is put together.
      now: () => (clock += 60_000) - 60_000,
      ...(over.quotaError ? { fetchQuota: async () => { throw over.quotaError; } } : {}),
      print: (md) => void events.push(md.split("\n")[0]!),
      updateState: over.updateState ?? ((mutate) => (events.push("save"), mutate(st), st)),
      log: (m) => void events.push(`log: ${m}`),
    }).catch((e) => void events.push(`threw: ${e.message}`));
    return { events, digest: st.digest };
  }
  const HEAD = "# 🤖 Agent digest — 2026-12-03 09:00";

  test("a default run is recorded after it's printed, with the time its window ended", async () => {
    expect(await runIt()).toEqual({ events: [HEAD, "save"], digest: { lastAt: iso(NOW) } });
  });
  test("so is one that couldn't read GitHub: it lists the jobs", async () => {
    expect(await runIt(undefined, { searchError: new Error("HTTP 502") })).toEqual({ events: [HEAD, "save"], digest: { lastAt: iso(NOW) } });
  });
  test("a run with --hours isn't", async () => {
    for (const h of [24, 48]) expect((await runIt(h)).events).toEqual([HEAD]);
  });
  test("a failed save is logged, and the digest is still printed", async () => {
    const { events } = await runIt(undefined, { updateState: () => { throw new Error("ENOSPC: no space left on device"); } });
    expect(events).toEqual([HEAD, "log: digest: couldn't record that it ran: ENOSPC: no space left on device"]);
  });
  test("an overlapping digest that started later keeps its record; a time in the future is replaced", async () => {
    expect((await runIt(undefined, { saved: { lastAt: iso(NOW + 30_000) } })).digest).toEqual({ lastAt: iso(NOW + 30_000) });
    expect((await runIt(undefined, { saved: { lastAt: iso(NOW + HOUR) } })).digest).toEqual({ lastAt: iso(NOW) });
  });
  test("a digest that fails records nothing", async () => {
    expect((await runIt(undefined, { quotaError: new Error("boom") })).events).toEqual(["threw: boom"]);
  });
});
