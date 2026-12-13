import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ownerAttention, type Attention } from "../src/attention";
import { readConfig, REPO_ROOT } from "../src/config";
import type { Decision } from "../src/decisions";
import type { IssueRef, TaskPrInfo } from "../src/github";
import { buildOverview, issueState, jobView, overviewQuery, reviewTargets, taskPrQuery, taskPrsFrom, type OverviewInput } from "../src/overview";
import { webhookBanner } from "../src/digest";
import { issueSearchCommand } from "../src/github";
import type { PipelineFault } from "../src/faults";
import { activeWebhookError, type Job, type RepoInfo, type State, type WebhookError } from "../src/store";

const cfg = { ...readConfig(undefined, null, null), owners: ["o"], exclude: ["o/gone"], stackBranch: "agent/improvements", staleMinutes: 60, launchTimeoutMinutes: 15 };
const NOW = Date.parse("2026-10-26T12:00:00Z");
const iso = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();

const ref = (repo: string, number: number, labels: string[] = [], over: Partial<IssueRef> = {}): IssueRef =>
  ({ repo, number, title: `t${number}`, labels, createdAt: iso(100 - number), url: `https://github.com/${repo}/issues/${number}`, ...over });
const dec = (repo: string, number: number, over: Partial<Decision> = {}): Decision =>
  ({ ...ref(repo, number, ["agent:decision"]), question: `q${number}?`, options: ["Keep", "Remove"], recommendation: "B", blocks: [], urgent: false, ...over });

describe("ownerAttention (shared with the digest)", () => {
  test("lists blockers, local checkouts, decisions, umbrellas and reviews, in the digest's order, with an action each", () => {
    const a = ownerAttention({
      needs: [ref("o/a", 8, ["agent:needs-human"]), ref("o/a", 9, ["agent:needs-human"])],
      review: [ref("o/b", 3, ["agent:review"])],
      stacked: [ref("o/b", 5), ref("o/a", 6), ref("o/a", 7)],
      decisions: [dec("o/a", 4, { blocks: [8] })],
      repoStates: {
        "o/a": { localSync: { status: "diverged", detail: "local main is 1 ahead and 2 behind", at: iso(1) } },
        "o/b": { localSync: { status: "behind-dirty", detail: "uncommitted changes", at: iso(1) } },
        "o/c": { localSync: { status: "in-sync", detail: "ok", at: iso(1) } },
      },
      umbrellaFor: (repo) => (repo === "o/a" ? { number: 12, url: "https://github.com/o/a/pull/12" } : undefined),
    });
    expect(a.map((x) => `${x.kind} ${x.repo}${x.number ? `#${x.number}` : ""}`)).toEqual([
      "needs-human o/a#8", "needs-human o/a#9", "local-checkout o/a", "local-checkout o/b", "decision o/a#4", "umbrella o/a#12", "umbrella o/b", "review o/b#3",
    ]);
    expect(a[0]).toMatchObject({ waitingOn: [4], action: "Answer decision #4: that unblocks it" });
    expect(a[1].waitingOn).toBeUndefined();
    expect(a[2]).toMatchObject({ blocking: true, detail: "local main is 1 ahead and 2 behind" });
    expect(a[3].blocking).toBe(false);
    expect(a[4].action).toContain('agentctl decide a#4 "<answer>"');
    expect(a[5]).toMatchObject({ stacked: 2, title: "2 stacked improvement(s)", action: "Review and merge umbrella PR #12 to land them" });
    expect(a[6]).toMatchObject({ stacked: 1, action: "Nothing to merge yet: the umbrella PR isn't open" });
    expect(a[6].url).toBeUndefined();
    for (const x of a) expect(x.action.length).toBeGreaterThan(10);
  });
});

describe("overview query", () => {
  test("one block per repo plus the digest's label searches, with names quoted", () => {
    const text = overviewQuery(["o/a", 'o/we"ird'], ["o"], "agent/improvements", "2026-10-19T12:00:00.000Z");
    expect(text).toContain('r0: repository(owner: "o", name: "a")');
    expect(text).toContain('r1: repository(owner: "o", name: "we\\"ird")');
    expect(text).toContain('headRefName: "agent/improvements"');
    expect(text).toContain('filterBy: {since: "2026-10-19T12:00:00.000Z"}');
    // The same query gh search issues --owner o --state open --label … sends for the digest.
    expect(text).toContain('needs0: search(type: ISSUE, first: 100, query: "label:agent:needs-human state:open type:issue user:o")');
    expect(text).toMatch(/decision0: search\([^\n]*\.\.\.Hit \.\.\. on Issue \{ body \}/);
  });

  test("a contributor repo is searched by repo, the same as gh search issues --repo", () => {
    expect(issueSearchCommand("o", "agent:ready").slice(3, 5)).toEqual(["--owner", "o"]);
    expect(issueSearchCommand("team/moot", "agent:ready").slice(3, 5)).toEqual(["--repo", "team/moot"]);
    const text = overviewQuery(["o/a", "team/moot"], ["o", "team/moot"], "agent/improvements", "x");
    expect(text).toContain('needs0: search(type: ISSUE, first: 100, query: "label:agent:needs-human state:open type:issue user:o")');
    expect(text).toContain('needs1: search(type: ISSUE, first: 100, query: "label:agent:needs-human state:open type:issue repo:team/moot")');
  });
});

describe("issue states and jobs", () => {
  test("labels map to one pipeline state, the most urgent first", () => {
    expect(issueState(["agent:improvement", "agent:needs-human", "agent:working"])).toBe("blocked");
    expect(issueState(["agent:decision"])).toBe("decision");
    expect(issueState(["agent:improvement", "agent:working"])).toBe("working");
    expect(issueState(["agent:improvement", "agent:stacked"])).toBe("stacked");
    expect(issueState(["agent:ready"])).toBe("queued");
    expect(issueState(["bug"])).toBe("other");
  });
  test("agent:ready + agent:review is a follow-up queued for the pump, not a PR to review (#85, #100)", () => {
    expect(issueState(["agent:ready", "agent:review"])).toBe("queued");
    expect(issueState(["agent:review"])).toBe("review");
    expect(issueState(["agent:ready", "agent:review", "agent:working"])).toBe("working");
    expect(issueState(["agent:ready", "agent:review", "agent:needs-human"])).toBe("blocked");
    expect(issueState(["agent:ready", "agent:review", "agent:decision"])).toBe("decision");
  });
  test("jobs past the pump's deadlines are stale; finished ones never are", () => {
    const job = (status: Job["status"], over: Partial<Job> = {}): Job => ({ id: "j-test-1", mode: "implement", repo: "o/a", defaultBranch: "main", status, attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true, createdAt: iso(2), notes: ["PRIVATE"], ...over });
    expect(jobView(job("launched", { createdAt: iso(0.5) }), cfg, NOW, 0).stale).toBe(true);
    expect(jobView(job("running", { heartbeatAt: iso(0.5) }), cfg, NOW, 0).stale).toBe(false);
    expect(jobView(job("running", { heartbeatAt: iso(1.5) }), cfg, NOW, 0).stale).toBe(true);
    expect(jobView(job("done", { finishedAt: iso(1) }), cfg, NOW, 0).stale).toBe(false);
    expect(JSON.stringify(jobView(job("running"), cfg, NOW, 0))).not.toContain("PRIVATE");
  });
});

describe("buildOverview", () => {
  const repo = (slug: string): RepoInfo => ({ slug, localPath: `/x/${slug}`, defaultBranch: "main", hasWorkflows: false, pushedAt: "", eligible: true });
  const labels = (...names: string[]) => ({ nodes: names.map((name) => ({ name })) });
  const issue = (n: number, ...l: string[]) => ({ number: n, title: `i${n}`, url: `https://github.com/o/a/issues/${n}`, createdAt: iso(100 - n), updatedAt: iso(1), labels: labels(...l) });
  const hit = (repo: string, n: number, ...l: string[]) => ({ ...issue(n, ...l), url: `https://github.com/${repo}/issues/${n}`, repository: { nameWithOwner: repo } });
  const pr = (n: number, head: string, base = "main") => ({ number: n, title: `p${n}`, url: `https://github.com/o/a/pull/${n}`, headRefName: head, baseRefName: base, isDraft: false, createdAt: iso(5), updatedAt: iso(1), author: { login: "o" }, reviewDecision: null });
  const search = (...nodes: any[]) => ({ issueCount: nodes.length, nodes });
  const running: Job = { id: "20261026-1100-implement-a-9-abcd", mode: "implement", repo: "o/a", issue: 9, defaultBranch: "main", status: "running", attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true, createdAt: iso(1), heartbeatAt: iso(0.1), notes: [] };
  const finished: Job = { ...running, id: "20261020-1100-plan-a-wxyz", mode: "plan", issue: undefined, status: "done", createdAt: iso(30), finishedAt: iso(29), summary: "filed #9" };
  const old: Job = { ...finished, id: "20261001-1100-plan-a-old1", finishedAt: iso(24 * 20) };

  const gh: Record<string, any> = {
    r0: {
      nameWithOwner: "o/a", url: "https://github.com/o/a", defaultBranchRef: { name: "main" },
      openPrs: { totalCount: 3, nodes: [pr(21, "agent/imp-9", "agent/improvements"), pr(20, "agent/improvements"), pr(19, "feature")] },
      umbrellas: { nodes: [
        { number: 20, title: "🤖 Agent improvements (2 stacked)", url: "https://github.com/o/a/pull/20", state: "OPEN", isDraft: false, createdAt: iso(10), mergedAt: null, closedAt: null },
        { number: 10, title: "old", url: "https://github.com/o/a/pull/10", state: "MERGED", isDraft: false, createdAt: iso(200), mergedAt: iso(50), closedAt: iso(50) },
      ] },
      stackMerged: { nodes: [
        { number: 18, title: "p18", url: "https://github.com/o/a/pull/18", mergedAt: iso(3), headRefName: "agent/imp-7" },
        { number: 17, title: "p17", url: "https://github.com/o/a/pull/17", mergedAt: iso(8), headRefName: "agent/imp-6" },
        { number: 9, title: "landed already", url: "https://github.com/o/a/pull/9", mergedAt: iso(60), headRefName: "agent/imp-3" },
      ] },
      merged: { nodes: [
        { number: 18, title: "p18", url: "u", mergedAt: iso(3), baseRefName: "agent/improvements", headRefName: "agent/imp-7" },
        { number: 10, title: "old", url: "u", mergedAt: iso(50), baseRefName: "main", headRefName: "agent/improvements" },
        { number: 2, title: "ancient", url: "u", mergedAt: iso(24 * 30), baseRefName: "main", headRefName: "x" },
      ] },
      openIssues: { totalCount: 8, nodes: [
        issue(1, "agent:vision"), issue(6, "agent:improvement", "agent:stacked"), issue(7, "agent:improvement", "agent:stacked"),
        issue(8, "agent:needs-human"), issue(9, "agent:improvement", "agent:working"), issue(11, "agent:improvement"), issue(12, "agent:ready"), issue(13, "bug"),
      ] },
      closedIssues: { nodes: [
        { number: 5, title: "decided", url: "u", closedAt: iso(2), stateReason: "COMPLETED", labels: labels("agent:decision") },
        { number: 4, title: "long ago", url: "u", closedAt: iso(24 * 10), stateReason: "COMPLETED", labels: labels() },
      ] },
    },
    needs0: search(hit("o/a", 8, "agent:needs-human"), hit("o/gone", 3, "agent:needs-human")),
    review0: search(),
    stacked0: search(hit("o/a", 6, "agent:stacked"), hit("o/a", 7, "agent:stacked"), hit("o/gone", 4, "agent:stacked")),
    decision0: search({ ...hit("o/a", 14, "agent:decision"), title: "❓ Keep it?", body: "## Question\nKeep it?\n\n## Options\n- A: yes\n- B: no\n\n## Blocks\n#8" }, { ...hit("o/gone", 2, "agent:decision"), body: "" }),
  };
  const input = (over: Partial<OverviewInput> = {}): OverviewInput => ({
    cfg, now: NOW, windowDays: 7, repos: [repo("o/a"), repo("o/b")], reposCachedAt: iso(1), gh, ghErrors: [{ message: "Could not resolve to a Repository with the name 'o/b'.", path: ["r1"] }],
    jobs: [running, finished, old], state: { repos: { "o/a": { localSync: { status: "in-sync", detail: "ok", at: iso(1) } } }, plansByDay: {} },
    pending: { "o/a": [{ number: 5, at: iso(2), question: "Keep it?", answer: "A: yes" }] }, paused: false, configured: true, ...over,
  });

  test("needs-you matches the digest's list, minus repos outside the pipeline's scope", () => {
    const o = buildOverview(input());
    expect(o.attention.map((a) => `${a.kind} ${a.repo}#${a.number}`)).toEqual(["needs-human o/a#8", "decision o/a#14", "umbrella o/a#20"]);
    expect(o.attention[0].waitingOn).toEqual([14]);
    expect(o.outOfScope.attention).toBe(0); // o/gone is excluded, so the digest leaves out its needs-human, umbrella and decision too
    expect(JSON.stringify(o)).not.toContain("o/gone");
    expect(o.github).toEqual({ available: true, errors: ["Could not resolve to a Repository with the name 'o/b'."], truncated: [] });
  });

  test("a queued follow-up (agent:ready + agent:review) is queued, not review attention; a plain agent:review issue is unchanged", () => {
    const r0 = { ...gh.r0, openIssues: { totalCount: 10, nodes: [...gh.r0.openIssues.nodes, issue(15, "agent:ready", "agent:review"), issue(16, "agent:review")] } };
    const o = buildOverview(input({ gh: { ...gh, r0, review0: search(hit("o/a", 15, "agent:ready", "agent:review"), hit("o/a", 16, "agent:review")) } }));
    expect(o.attention.filter((a) => a.kind === "review").map((a) => a.number)).toEqual([16]);
    const a = o.repos[0];
    expect(a.attention.filter((x) => x.kind === "review").map((x) => x.number)).toEqual([16]);
    expect(a.issues.review.map((i) => i.number)).toEqual([16]);
    expect(a.issues.queued.find((i) => i.number === 15)).toMatchObject({ state: "queued", queue: "task" });
    // Only the state of such issues changes: the JSON keeps its shape.
    const plain = buildOverview(input());
    expect(Object.keys(o).sort()).toEqual(Object.keys(plain).sort());
    expect(Object.keys(a).sort()).toEqual(Object.keys(plain.repos[0]).sort());
    expect(Object.keys(a.issues).sort()).toEqual(Object.keys(plain.repos[0].issues).sort());
  });

  describe("review attention from the review issues' agent PRs (#115)", () => {
    const node = (n: number, state: string, isCrossRepository = false) => ({ number: n, url: `https://github.com/o/a/pull/${n}`, state, isCrossRepository });
    const reviewGh = { ...gh, review0: search(hit("o/a", 16, "agent:review"), hit("o/a", 15, "agent:ready", "agent:review"), hit("o/gone", 3, "agent:review"), hit("o/other", 4, "agent:review"), hit("o/b", 5, "agent:review")) };
    const reviewOf = (taskPrs?: Record<string, TaskPrInfo>) => buildOverview(input({ gh: reviewGh, taskPrs })).attention.filter((a) => a.kind === "review" && a.repo === "o/a");
    const plain: Attention = { kind: "review", repo: "o/a", number: 16, url: "https://github.com/o/a/issues/16", title: "i16", action: "Review and merge the agent's PR for this issue" };
    const pr = (n: number, state: TaskPrInfo["state"]): TaskPrInfo => ({ number: n, url: `https://github.com/o/a/pull/${n}`, state });

    test("the targets are the in-scope review hits minus excluded repos and queued follow-ups; the query asks for each one's task branch by exact head", () => {
      // o/gone is excluded (even if listed), o/other isn't one of the overview's repos, #15 is a queued follow-up.
      const targets = reviewTargets(cfg, reviewGh, ["o/a", "O/B", "o/gone"]);
      expect(targets).toEqual([{ repo: "o/a", issue: 16 }, { repo: "o/b", issue: 5 }]);
      expect(reviewTargets(cfg, null, ["o/a"])).toEqual([]);
      expect(taskPrQuery(targets)).toBe([
        "query {",
        '  t0: repository(owner: "o", name: "a") { pullRequests(headRefName: "agent/task-16", first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { totalCount nodes { number url state isCrossRepository } } }',
        '  t1: repository(owner: "o", name: "b") { pullRequests(headRefName: "agent/task-5", first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { totalCount nodes { number url state isCrossRepository } } }',
        "}",
      ].join("\n"));
    });

    test("the answer: an open PR wins, else the newest; fork PRs and targets GitHub didn't answer for are left out", () => {
      const targets = [{ repo: "O/A", issue: 16 }, { repo: "o/a", issue: 17 }, { repo: "o/a", issue: 18 }, { repo: "o/a", issue: 19 }];
      const data = {
        t0: { pullRequests: { nodes: [node(40, "MERGED"), node(31, "CLOSED"), node(25, "OPEN")] } },
        t1: { pullRequests: { nodes: [node(41, "OPEN", true), node(30, "CLOSED")] } },
        t2: null,
        t3: { pullRequests: { nodes: [] } },
      };
      expect(taskPrsFrom(targets, data)).toEqual({ "o/a#16": pr(25, "OPEN"), "o/a#17": pr(30, "CLOSED") });
      expect(taskPrsFrom(targets, null)).toEqual({});
    });

    test("a cut-off answer or an error on a target withholds a closed or merged PR; an open one still counts", () => {
      const targets = [{ repo: "o/a", issue: 16 }, { repo: "o/a", issue: 17 }, { repo: "o/a", issue: 18 }];
      const data = {
        t0: { pullRequests: { totalCount: 12, nodes: [node(40, "CLOSED")] } }, // 11 more not read: an open one may be among them
        t1: { pullRequests: { totalCount: 12, nodes: [node(41, "OPEN")] } },
        t2: { pullRequests: { totalCount: 1, nodes: [node(42, "MERGED")] } },
      };
      expect(taskPrsFrom(targets, data)).toEqual({ "o/a#17": pr(41, "OPEN"), "o/a#18": pr(42, "MERGED") });
      expect(taskPrsFrom(targets, data, [{ message: "boom", path: ["t2", "pullRequests"] }])).toEqual({ "o/a#17": pr(41, "OPEN") });
    });

    test("closed: the closed-PR detail and action; merged: close the issue", () => {
      expect(reviewOf({ "o/a#16": pr(31, "CLOSED") })).toEqual([{
        ...plain, pr: pr(31, "CLOSED"), detail: "Its agent PR #31 was closed without merging",
        action: "Close the issue if you don't want it, or comment what to change and add agent:ready again for another attempt",
      }]);
      expect(reviewOf({ "o/a#16": pr(31, "MERGED") })).toEqual([{ ...plain, pr: pr(31, "MERGED"), detail: "Its agent PR #31 was merged", action: "Close the issue (the PR didn't close it)" }]);
      expect(buildOverview(input({ gh: reviewGh, taskPrs: { "o/a#16": pr(31, "MERGED") } })).repos[0].attention.find((a) => a.kind === "review")?.detail).toBe("Its agent PR #31 was merged");
    });

    test("open: the PR rides along and the action is unchanged", () => {
      expect(reviewOf({ "o/a#16": pr(33, "OPEN") })).toEqual([{ ...plain, pr: pr(33, "OPEN") }]);
    });

    test("no PR found, or no lookup (the second call failed): exactly today's item", () => {
      expect(reviewOf({})).toEqual([plain]);
      expect(reviewOf(undefined)).toEqual([plain]);
      expect(reviewOf({ "o/a#17": pr(31, "CLOSED") })).toEqual([plain]);
    });

    test("the JSON only gains fields: same keys at the top and per repo, same attention kinds", () => {
      const now = buildOverview(input({ gh: reviewGh, taskPrs: { "o/a#16": pr(31, "CLOSED") } }));
      const then = buildOverview(input({ gh: reviewGh }));
      expect(Object.keys(now).sort()).toEqual(Object.keys(then).sort());
      expect(Object.keys(now.repos[0]).sort()).toEqual(Object.keys(then.repos[0]).sort());
      const [a, b] = [now.attention.find((x) => x.kind === "review")!, then.attention.find((x) => x.kind === "review")!];
      for (const k of Object.keys(b)) if (k !== "action") expect((a as any)[k]).toEqual((b as any)[k]);
    });
  });

  test("after the machine was off, a job is stale only once the reaper would stall it (#122)", () => {
    const silent: Job = { ...running, createdAt: iso(12), heartbeatAt: iso(11) };
    const stale = (state: Partial<State>) =>
      buildOverview(input({ jobs: [silent], state: { repos: {}, plansByDay: {}, ...state } })).repos[0].jobs.active[0]!.stale;
    expect(stale({ lastPassAt: iso(0.1) })).toBe(true);
    expect(stale({ lastPassAt: iso(0.1), pumpResumedAt: iso(0.5) })).toBe(false);
    expect(stale({ lastPassAt: iso(0.1), pumpResumedAt: iso(1.1) })).toBe(true);
    // Booted, but the first pass hasn't run yet: it will start the job's window afresh.
    expect(stale({ lastPassAt: iso(11) })).toBe(false);
  });

  test("per repo: umbrella first, what's stacked since the last merged umbrella, the queue, and links between issues, jobs and PRs", () => {
    const a = buildOverview(input()).repos[0];
    expect(a.available).toBe(true);
    expect(a.vision).toEqual({ number: 1, title: "i1", url: "https://github.com/o/a/issues/1" });
    expect(a.openPrs.map((p) => `${p.number} ${p.kind}${p.issue ? ` #${p.issue}` : ""}`)).toEqual(["20 umbrella", "21 improvement #9", "19 other"]);
    expect(a.umbrella?.number).toBe(20);
    expect(a.lastUmbrella).toMatchObject({ number: 10, state: "MERGED" });
    expect(a.stackedPrs.map((p) => [p.number, p.issue])).toEqual([[17, 6], [18, 7]]);
    expect(a.issues.stacked.map((i) => i.number)).toEqual([6, 7]);
    expect(a.issues.working[0]).toMatchObject({ number: 9, job: { id: running.id, stale: false }, pr: { number: 21 } });
    expect(a.issues.queued.map((i) => `${i.number} ${i.queue}`)).toEqual(["12 task", "11 implement"]); // the pump's order
    expect(a.issues.blocked[0]).toMatchObject({ number: 8, waitingOn: [14] });
    expect(a.issues.other.map((i) => i.number)).toEqual([13]);
    expect(a.hold).toBe(`One job per repo: queued work waits for implement job ${running.id}`);
    expect(a.resolved.issues.map((i) => i.number)).toEqual([5]);
    expect(a.resolved.prs.map((p) => `${p.number} ${p.intoStack}`)).toEqual(["18 true", "10 false"]);
    expect(a.jobs.active.map((j) => j.id)).toEqual([running.id]);
    expect(a.jobs.recent.map((j) => j.id)).toEqual([finished.id]);
    expect(a.pendingAnswers).toEqual([{ number: 5, question: "Keep it?", answer: "A: yes", at: iso(2) }]);
    expect(a.attention.map((x) => x.kind)).toEqual(["needs-human", "decision", "umbrella"]);
  });

  test("a repo GitHub returned nothing for is unavailable, with the reason, but keeps its local readings", () => {
    const b = buildOverview(input({ jobs: [{ ...running, repo: "o/b" }] })).repos[1];
    expect(b).toMatchObject({ slug: "o/b", available: false, error: "Could not resolve to a Repository with the name 'o/b'.", umbrella: null, openPrs: [] });
    expect(b.jobs.active).toHaveLength(1);
  });

  test("paused and rejected stacks say why the queue isn't moving", () => {
    const paused = structuredClone(gh);
    paused.r0.openIssues.nodes[0].labels = labels("agent:vision", "agent:paused");
    expect(buildOverview(input({ gh: paused, jobs: [] })).repos[0]).toMatchObject({ paused: true, hold: "The improvement agent is paused here (agent:paused on the vision issue)" });
    const rejected = structuredClone(gh);
    rejected.r0.umbrellas.nodes = [{ ...rejected.r0.umbrellas.nodes[0], state: "CLOSED", closedAt: iso(1) }, rejected.r0.umbrellas.nodes[1]];
    expect(buildOverview(input({ gh: rejected, jobs: [] })).repos[0].hold).toBe("Umbrella PR #20 was closed without merging, so the improvement agent is paused here");
    const diverged = input({ jobs: [], state: { repos: { "o/a": { localSync: { status: "diverged", detail: "1 ahead, 1 behind", at: iso(1) } } }, plansByDay: {} } });
    const o = buildOverview(diverged);
    expect(o.repos[0].hold).toBe("Agents skip this repo until your local checkout is reconciled with origin");
    expect(o.attention.some((a) => a.kind === "local-checkout" && a.blocking)).toBe(true);
  });

  test("without GitHub: every repo is unavailable and only local items are listed", () => {
    const o = buildOverview(input({ gh: null, ghErrors: [{ message: "gh api graphql failed (1): network down" }],
      state: { repos: { "o/a": { localSync: { status: "error", detail: "git fetch failed", at: iso(1) } } }, plansByDay: {} } }));
    expect(o.github.available).toBe(false);
    expect(o.github.errors).toEqual(["gh api graphql failed (1): network down"]);
    expect(o.repos.every((r) => !r.available && r.error === "GitHub unavailable")).toBe(true);
    expect(o.attention.map((a) => a.kind)).toEqual(["local-checkout"]);
    expect(o.repos[0].jobs.active).toHaveLength(1);
  });

  test("a conflicting umbrella with failing checks is marked stuck; a fresh green one isn't", () => {
    expect("stuck" in buildOverview(input()).attention.find((a) => a.kind === "umbrella")!).toBe(false);
    const red = structuredClone(gh);
    Object.assign(red.r0.umbrellas.nodes[0], { mergeable: "CONFLICTING", commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } });
    const u = buildOverview(input({ gh: red })).attention.find((a) => a.kind === "umbrella")!;
    expect(u).toMatchObject({ number: 20, stuck: ["conflicting", "failing-checks"], detail: "it has merge conflicts; its checks are failing" });
    expect(u.action).toContain("review and merge umbrella PR #20");
    const atCap = structuredClone(gh);
    atCap.stacked0 = search(...Array.from({ length: cfg.maxStackedPerRepo }, (_, i) => hit("o/a", 30 + i, "agent:stacked")));
    atCap.r0.umbrellas.nodes[0].createdAt = iso(72);
    expect(buildOverview(input({ gh: atCap })).attention.find((a) => a.kind === "umbrella")!.stuck).toEqual(["at-cap", "stale"]);
  });

  test("the umbrella query asks for mergeability and the head commit's check rollup", () => {
    expect(overviewQuery(["o/a"], ["o"], "agent/improvements", "x")).toContain("closedAt mergeable commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }");
  });

  test("a search with more results than it returned is reported as truncated", () => {
    const big = { ...gh, needs0: { ...gh.needs0, issueCount: 250 } };
    expect(buildOverview(input({ gh: big })).github.truncated).toEqual(["agent:needs-human search (250 results, first 2 used)"]);
  });

  test("carries the webhook error only while it is active, without touching needs-you", () => {
    const err: WebhookError = { urlHash: "0123456789ab", status: 404, message: "hook_not_found", since: iso(3), lastAt: iso(0.1), count: 7 };
    const plain = buildOverview(input());
    expect("webhookError" in plain).toBe(false);
    expect("webhookError" in buildOverview(input({ webhookError: null }))).toBe(false);
    const failing = buildOverview(input({ webhookError: err }));
    expect(failing.webhookError).toEqual(err);
    expect(failing.attention).toEqual(plain.attention);
    expect(failing.version).toBe(plain.version);
  });

  test("carries pipeline faults only when there is one, unfiltered by repo scope, without touching needs-you", () => {
    const fault: PipelineFault = { kind: "pump-not-ticking", title: "The pump isn't ticking", detail: "d", action: "a", since: iso(2) };
    const plain = buildOverview(input());
    expect("pipelineFaults" in plain).toBe(false);
    expect("pipelineFaults" in buildOverview(input({ pipelineFaults: [] }))).toBe(false);
    const faulty = buildOverview(input({ pipelineFaults: [fault] }));
    expect(faulty.pipelineFaults).toEqual([fault]);
    expect(faulty.attention).toEqual(plain.attention);
    expect(faulty.repos).toEqual(plain.repos);
  });
});

describe("digest webhook banner", () => {
  const url = "https://hooks.example.test/secret-token";
  const state = { webhookError: { urlHash: new Bun.CryptoHasher("sha256").update(url).digest("hex").slice(0, 12), status: 404, message: "hook_not_found", since: "2026-12-01T06:00:00.000Z", lastAt: "2026-12-01T09:00:00.000Z", count: 12 } };
  test("shows status, since when, the count and the fix while the webhook still has that URL", () => {
    const banner = webhookBanner(activeWebhookError(state, url));
    expect(banner).toEqual([
      "> 🚨 **The worker webhook is refusing launches:** HTTP 404 (hook_not_found) since 2026-12-01 06:00 UTC, 12 failed launch(es). No jobs can start until it's fixed: recreate the Agent job webhook from the control thread (`t3/recreate-agent-job.md`).",
      "",
    ]);
    expect(banner.join("\n")).not.toContain("secret-token");
  });
  test("is gone once the webhook was recreated, when there's no URL, or with no error", () => {
    expect(webhookBanner(activeWebhookError(state, `${url}-new`))).toEqual([]);
    expect(webhookBanner(activeWebhookError(state, null))).toEqual([]);
    expect(webhookBanner(activeWebhookError({}, url))).toEqual([]);
  });
});

describe("overview is read-only", () => {
  test("it never writes pipeline state or edits GitHub", () => {
    const src = ["src/overview.ts", "src/attention.ts"].map((f) => readFileSync(join(REPO_ROOT, f), "utf8")).join("\n");
    for (const w of ["writeJson", "saveState", "saveIndex", "saveJob", "settleDecisions", "editLabels", "comment(", "writeFileSync", "runOk(", "syncLocalCheckout"]) expect(src).not.toContain(w);
  });
});
