import { describe, expect, test } from "bun:test";
import { ownerAttention, umbrellaStuck, UMBRELLA_STALE_HOURS, type Attention, type AttentionInput, type UmbrellaInfo } from "../src/attention";
import { stuckLines } from "../src/digest";
import { pickTaskPr, rollupState } from "../src/github";
import type { IssueRef, TaskPrInfo } from "../src/github";
import { atStackCap } from "../src/select";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const H = 3_600_000;
const stackedIn = (repo: string, n: number): IssueRef[] =>
  Array.from({ length: n }, (_, i) => ({ repo, number: 100 + i, title: `s${i}`, labels: ["agent:stacked"], createdAt: ago(H), url: `https://github.com/${repo}/issues/${100 + i}` }));
const pr = (over: Partial<UmbrellaInfo> = {}): UmbrellaInfo =>
  ({ number: 22, url: "https://github.com/o/r/pull/22", createdAt: ago(5 * H), mergeable: "MERGEABLE", checks: "SUCCESS", ...over });
const umbrella = (stacked: number, p: UmbrellaInfo | undefined, over: Partial<AttentionInput> = {}) =>
  ownerAttention({ needs: [], review: [], stacked: stackedIn("o/r", stacked), decisions: [], repoStates: {}, umbrellaFor: () => p, stackCap: 8, now: NOW, ...over })
    .find((a) => a.kind === "umbrella")!;

describe("review attention", () => {
  const ref = (number: number, labels: string[]): IssueRef => ({ repo: "o/r", number, title: `r${number}`, labels, createdAt: ago(H), url: `https://github.com/o/r/issues/${number}` });
  test("a follow-up the owner sent back (agent:ready + agent:review) is left out; a plain agent:review issue stays", () => {
    const a = ownerAttention({ needs: [], review: [ref(1, ["agent:ready", "agent:review"]), ref(2, ["agent:review"])], stacked: [], decisions: [], repoStates: {}, umbrellaFor: () => undefined });
    expect(a.map((x) => `${x.kind} #${x.number}`)).toEqual(["review #2"]);
  });
});

describe("review attention from the issue's agent PR (#115)", () => {
  const ref = (number: number, labels = ["agent:review"]): IssueRef => ({ repo: "o/r", number, title: `r${number}`, labels, createdAt: ago(H), url: `https://github.com/o/r/issues/${number}` });
  const pr = (number: number, state: TaskPrInfo["state"]): TaskPrInfo => ({ number, url: `https://github.com/o/r/pull/${number}`, state });
  const review = (taskPrFor: AttentionInput["taskPrFor"], issues = [ref(5)]) =>
    ownerAttention({ needs: [], review: issues, stacked: [], decisions: [], repoStates: {}, umbrellaFor: () => undefined, taskPrFor }).filter((a) => a.kind === "review");
  const plain: Attention = { kind: "review", repo: "o/r", number: 5, url: "https://github.com/o/r/issues/5", title: "r5", action: "Review and merge the agent's PR for this issue" };

  test("closed without merging: the detail and what to do with the issue, not review and merge", () => {
    expect(review(() => pr(6, "CLOSED"))).toEqual([{
      ...plain, pr: pr(6, "CLOSED"), detail: "Its agent PR #6 was closed without merging",
      action: "Close the issue if you don't want it, or comment what to change and add agent:ready again for another attempt",
    }]);
  });

  test("merged with the issue still open: close the issue", () => {
    expect(review(() => pr(6, "MERGED"))).toEqual([{ ...plain, pr: pr(6, "MERGED"), detail: "Its agent PR #6 was merged", action: "Close the issue (the PR didn't close it)" }]);
  });

  test("open: the PR rides along, the action is unchanged", () => {
    expect(review(() => pr(6, "OPEN"))).toEqual([{ ...plain, pr: pr(6, "OPEN") }]);
  });

  test("no PR found, no lookup at all: exactly today's item", () => {
    expect(review(() => undefined)).toEqual([plain]);
    expect(review(undefined)).toEqual([plain]);
  });

  test("the lookup is asked per issue, and never for a queued follow-up", () => {
    const asked: string[] = [];
    const out = review((repo, n) => (asked.push(`${repo}#${n}`), n === 5 ? pr(6, "CLOSED") : undefined), [ref(5), ref(7), ref(8, ["agent:ready", "agent:review"])]);
    expect(asked).toEqual(["o/r#5", "o/r#7"]);
    expect(out.map((a) => [a.number, a.detail])).toEqual([[5, "Its agent PR #6 was closed without merging"], [7, undefined]]);
  });
});

describe("pickTaskPr", () => {
  const p = (number: number, state: string) => ({ number, url: `u${number}`, state });
  test("an open PR wins; otherwise the newest; unknown states and fork PRs are ignored; none is undefined", () => {
    expect(pickTaskPr([p(9, "CLOSED"), p(4, "OPEN"), p(7, "MERGED")])).toEqual({ number: 4, url: "u4", state: "OPEN" });
    expect(pickTaskPr([p(3, "CLOSED"), p(9, "MERGED"), p(7, "CLOSED")])).toEqual({ number: 9, url: "u9", state: "MERGED" });
    expect(pickTaskPr([p(3, "DRAFT")])).toBeUndefined();
    expect(pickTaskPr([{ ...p(9, "OPEN"), isCrossRepository: true }, { ...p(4, "CLOSED"), isCrossRepository: false }])).toEqual({ number: 4, url: "u4", state: "CLOSED" });
    expect(pickTaskPr([])).toBeUndefined();
  });
});

describe("stuck stack (umbrella attention)", () => {
  test("each reason on its own", () => {
    expect(umbrella(8, pr()).stuck).toEqual(["at-cap"]);
    expect(umbrella(9, pr()).stuck).toEqual(["at-cap"]);
    expect(umbrella(2, pr({ createdAt: ago(UMBRELLA_STALE_HOURS * H) })).stuck).toEqual(["stale"]);
    expect(umbrella(2, pr({ mergeable: "CONFLICTING" })).stuck).toEqual(["conflicting"]);
    expect(umbrella(2, pr({ checks: "FAILURE" })).stuck).toEqual(["failing-checks"]);
    expect(umbrella(2, pr({ checks: "ERROR" })).stuck).toEqual(["failing-checks"]);
  });

  test("the 48h boundary: 47h59m is fresh, 48h is stale", () => {
    expect(umbrella(2, pr({ createdAt: ago(48 * H - 60_000) })).stuck).toBeUndefined();
    expect(umbrella(2, pr({ createdAt: ago(48 * H) })).stuck).toEqual(["stale"]);
  });

  test("at the cap with no open umbrella", () => {
    const a = umbrella(8, undefined);
    expect(a).toMatchObject({ stuck: ["at-cap"], detail: "at the stack cap (8/8), so planning for this repo is paused; no umbrella PR is open" });
    expect(a.action).toBe("Open the umbrella PR (agentctl stack pr o/r), then review and merge it to resume planning");
    expect(a.url).toBeUndefined();
  });

  test("not stuck: fresh and mergeable with green or pending checks, UNKNOWN mergeability, no rollup, under the cap", () => {
    const plain = { kind: "umbrella", repo: "o/r", number: 22, url: "https://github.com/o/r/pull/22", title: "2 stacked improvement(s)", stacked: 2, action: "Review and merge umbrella PR #22 to land them" };
    for (const p of [pr(), pr({ checks: "PENDING" }), pr({ checks: "EXPECTED" }), pr({ mergeable: "UNKNOWN" }), pr({ checks: null }), pr({ checks: undefined, mergeable: undefined, createdAt: undefined })]) {
      const a = umbrella(2, p);
      expect(a).toEqual(plain as any); // the existing shape exactly: no stuck, no detail
      expect("stuck" in a).toBe(false);
    }
    expect(umbrella(7, pr()).stuck).toBeUndefined();
    expect(umbrella(2, undefined)).toEqual({ kind: "umbrella", repo: "o/r", title: "2 stacked improvement(s)", stacked: 2, action: "Nothing to merge yet: the umbrella PR isn't open" });
  });

  test("without a stack cap, at-cap is never set", () => {
    expect(umbrella(50, pr(), { stackCap: undefined }).stuck).toBeUndefined();
  });

  test("several reasons: all listed, in order, with one action that names each fix", () => {
    const a = umbrella(8, pr({ createdAt: ago(3 * 24 * H + 5 * H), mergeable: "CONFLICTING", checks: "FAILURE" }));
    expect(a.stuck).toEqual(["at-cap", "stale", "conflicting", "failing-checks"]);
    expect(a.detail).toBe("at the stack cap (8/8), so planning for this repo is paused; open 3 days; it has merge conflicts; its checks are failing");
    expect(a.action).toBe("Resolve its merge conflicts on the stack branch (merge the default branch into it), then look at its failing checks, then review and merge umbrella PR #22 to land them and resume planning");
    expect(a).toMatchObject({ number: 22, url: "https://github.com/o/r/pull/22", stacked: 8 });
  });

  test("umbrellaStuck and select share one cap definition", () => {
    expect(atStackCap(7, { maxStackedPerRepo: 8 })).toBe(false);
    expect(atStackCap(8, { maxStackedPerRepo: 8 })).toBe(true);
    expect(umbrellaStuck(8, undefined, 8, NOW)).toEqual(["at-cap"]);
    expect(umbrellaStuck(7, undefined, 8, NOW)).toEqual([]);
  });

  test("defaults now to the current time", () => {
    expect(umbrella(2, pr({ createdAt: new Date(Date.now() - 49 * H).toISOString() }), { now: undefined }).stuck).toEqual(["stale"]);
  });
});

describe("digest: stuck stacks under Needs you", () => {
  test("one line per stuck umbrella, with its reasons and one action, linking only the PR", () => {
    const stale = umbrella(8, pr({ createdAt: ago(3 * 24 * H) }));
    const lines = stuckLines([stale, umbrella(2, pr()), umbrella(8, undefined)]);
    expect(lines).toEqual([
      "- **o/r**: [umbrella PR #22](https://github.com/o/r/pull/22) is stuck: at the stack cap (8/8), so planning for this repo is paused; open 3 days. Review and merge umbrella PR #22 to land them and resume planning.",
      "- **o/r**: the stack is stuck: at the stack cap (8/8), so planning for this repo is paused; no umbrella PR is open. Open the umbrella PR (agentctl stack pr o/r), then review and merge it to resume planning.",
    ]);
    const text = lines.join("\n");
    expect(text.match(/https?:\/\/[^\s)]+/g)).toEqual(["https://github.com/o/r/pull/22"]);
    expect(text).not.toMatch(/\/home\/|token/i);
  });
});

describe("rollupState (gh pr --json statusCheckRollup)", () => {
  const run = (status: string, conclusion: string | null = null) => ({ __typename: "CheckRun", name: "c", status, conclusion });
  const st = (state: string) => ({ __typename: "StatusContext", context: "s", state });
  test("failure wins, then pending, else success; none without checks", () => {
    expect(rollupState(undefined)).toBeNull();
    expect(rollupState([])).toBeNull();
    expect(rollupState([run("COMPLETED", "SUCCESS"), run("COMPLETED", "SKIPPED"), st("SUCCESS")])).toBe("SUCCESS");
    expect(rollupState([run("COMPLETED", "SUCCESS"), run("IN_PROGRESS")])).toBe("PENDING");
    expect(rollupState([run("IN_PROGRESS"), run("COMPLETED", "FAILURE")])).toBe("FAILURE");
    expect(rollupState([run("COMPLETED", "TIMED_OUT")])).toBe("FAILURE");
    expect(rollupState([st("PENDING")])).toBe("PENDING");
    expect(rollupState([st("ERROR")])).toBe("FAILURE");
  });
});
