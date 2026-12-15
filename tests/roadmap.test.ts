import { describe, expect, test } from "bun:test";
import { failedBlocks, type GraphqlResult } from "../src/github";
import { annotateRoadmap, issuesQuery, parseStatuses, reconcileRoadmaps, roadmapRefs, visionQuery, workStatus, type RoadmapIO, type WorkStatus } from "../src/roadmap";

const vision = (roadmap: string) => `## What it is\nA tool (#3 is mentioned here).\n\n## Roadmap\n\n${roadmap}\n\n## Needs the owner\n- ❓ #7 Which API?\n\n## Log\n- 2026-10-20: filed #12\n`;
const st = (o: Record<number, WorkStatus>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));
const roadmapOf = (body: string) => body.split("## Roadmap\n\n")[1].split("\n\n## Needs")[0];

describe("roadmap statuses", () => {
  test("only issues carrying an agent work label have a status", () => {
    const f = (state: string, labels: string[], stateReason: string | null = null) => workStatus({ state, stateReason, labels });
    expect(f("OPEN", ["agent:decision"])).toBeNull();
    expect(f("OPEN", ["agent:vision"])).toBeNull();
    expect(f("CLOSED", ["agent:improvement"], "COMPLETED")).toBe("done");
    expect(f("CLOSED", ["agent:ready"], "NOT_PLANNED")).toBe("dropped");
    expect(f("CLOSED", ["agent:improvement"], "DUPLICATE")).toBe("dropped");
    expect(f("OPEN", ["agent:improvement", "agent:stacked"])).toBe("stacked");
    expect(f("OPEN", ["agent:ready", "agent:review"])).toBe("review");
    expect(f("OPEN", ["agent:improvement", "agent:needs-human"])).toBe("needs");
    expect(f("OPEN", ["agent:improvement", "agent:working"])).toBe("working");
    expect(f("OPEN", ["agent:improvement"])).toBe("queued");
  });

  test("refs are read from the Roadmap section only, not other repos' issues or HTML entities", () => {
    const body = vision("1. **A.** [agent-feasible] #12, #15\n2. **B.** see other/repo#40 and &#38; [needs owner: #7]");
    expect(roadmapRefs(body)).toEqual([12, 15, 7]);
    expect(roadmapRefs("## What it is\n#4")).toEqual([]);
  });

  test("an item whose work all merged is marked done; one still stacked waits for the umbrella", () => {
    const body = vision("1. **A.** [agent-feasible] Work: #12\n2. **B.** Work: #15, #16\n3. **C.** no work filed yet");
    const out = annotateRoadmap(body, st({ 12: "done", 15: "done", 16: "stacked" }));
    expect(roadmapOf(out)).toBe(
      "1. ✅ Done — **A.** [agent-feasible] Work: #12 (✅ done)\n" +
      "2. 📦 Stacked, merge the umbrella PR to land it — **B.** Work: #15 (✅ done), #16 (📦 stacked)\n" +
      "3. **C.** no work filed yet");
    // Everything outside the Roadmap is untouched.
    expect(out.replace(roadmapOf(out), "")).toBe(body.replace(roadmapOf(body), ""));
  });

  test("open work leaves the item unmarked; decisions and dropped issues don't count", () => {
    const out = annotateRoadmap(vision("1. **A.** [needs owner: #7] Work: #12, #13\n2. **B.** Work: #14, #20"), st({ 12: "done", 13: "working", 14: "done", 20: "dropped" }));
    expect(roadmapOf(out)).toBe("1. **A.** [needs owner: #7] Work: #12 (✅ done), #13 (🔨 in progress)\n2. ✅ Done — **B.** Work: #14 (✅ done), #20 (✖ dropped)");
  });

  test("a [partial] item is never marked done, only partly done", () => {
    const out = annotateRoadmap(vision("1. **A.** [partial] Work: #12"), st({ 12: "done" }));
    expect(roadmapOf(out)).toBe("1. 🟡 Partly done — **A.** [partial] Work: #12 (✅ done)");
    expect(roadmapOf(annotateRoadmap(vision("1. **A.** [partial] Work: #12"), st({ 12: "queued" })))).toBe("1. **A.** [partial] Work: #12 (⏳ queued)");
    // [partial] counts from the item's line to its last Work: line, across sub-bullets and blank lines; not after it.
    const spread = "1. **A.** [partial]\n   - detail\n\n   Work: #12.";
    expect(roadmapOf(annotateRoadmap(vision(spread), st({ 12: "done" })))).toBe("1. 🟡 Partly done — **A.** [partial]\n   - detail\n\n   Work: #12 (✅ done).");
    const after = "1. **A.**\n   Work: #12.\n   - [partial] is mentioned only below the list";
    expect(roadmapOf(annotateRoadmap(vision(after), st({ 12: "done" })))).toBe("1. ✅ Done — **A.**\n   Work: #12 (✅ done).\n   - [partial] is mentioned only below the list");
  });

  test("re-running is idempotent and replaces stale badges and markers", () => {
    const body = vision("1. **A.** Work: #12\n   continued, Work: #13\n- **B.** Work: #14");
    const once = annotateRoadmap(body, st({ 12: "stacked", 13: "stacked", 14: "queued" }));
    expect(annotateRoadmap(once, st({ 12: "stacked", 13: "stacked", 14: "queued" }))).toBe(once);
    expect(roadmapOf(once)).toBe("1. 📦 Stacked, merge the umbrella PR to land it — **A.** Work: #12 (📦 stacked)\n   continued, Work: #13 (📦 stacked)\n- **B.** Work: #14 (⏳ queued)");
    const later = annotateRoadmap(once, st({ 12: "done", 13: "done", 14: "working" }));
    expect(roadmapOf(later)).toBe("1. ✅ Done — **A.** Work: #12 (✅ done)\n   continued, Work: #13 (✅ done)\n- **B.** Work: #14 (🔨 in progress)");
    // Reopened work takes the marker away again.
    expect(roadmapOf(annotateRoadmap(later, st({ 12: "queued", 13: "done", 14: "working" })))).toBe(
      "1. **A.** Work: #12 (⏳ queued)\n   continued, Work: #13 (✅ done)\n- **B.** Work: #14 (🔨 in progress)");
  });

  test("markers belong to the pump: one on an item without linked work on a Work: line is removed", () => {
    expect(roadmapOf(annotateRoadmap(vision("1. ✅ Done — **A.** shipped by the owner"), st({})))).toBe("1. **A.** shipped by the owner");
    expect(roadmapOf(annotateRoadmap(vision("1. 🟡 Partly done — **A.** Work: #7 (a decision)"), st({})))).toBe("1. **A.** Work: #7 (a decision)");
  });

  test("a passing mention of a done issue gets a badge but marks nothing; a stale ✅ on it is removed", () => {
    const body = vision("1. **A bug.** came back after #20 landed.\n   [agent-feasible]\n2. ✅ Done — **Another.** see #44 for history\n   [agent-feasible]");
    const out = annotateRoadmap(body, st({ 20: "done", 44: "done" }));
    expect(roadmapOf(out)).toBe("1. **A bug.** came back after #20 (✅ done) landed.\n   [agent-feasible]\n2. **Another.** see #44 (✅ done) for history\n   [agent-feasible]");
    // A mention before Work: on the Work: line itself doesn't count either: the open #20 doesn't hold back the done #92.
    expect(roadmapOf(annotateRoadmap(vision("1. **A.** reopens the #20 bug. Work: #92."), st({ 20: "queued", 92: "done" })))).toBe(
      "1. ✅ Done — **A.** reopens the #20 (⏳ queued) bug. Work: #92 (✅ done).");
  });

  test("a Work: line after a sub-bullet, a blank line and a paragraph still belongs to its item", () => {
    const item = "2. **A follow-up launches again:** the README flow did nothing.\n   - The fix: hand off with agent:review only.\n\n   Later paragraph about #20.\n   [agent-feasible] Work: #85.\n3. **Next.** [agent-feasible] Work: #90.";
    const out = annotateRoadmap(vision(item), st({ 20: "done", 85: "stacked", 90: "queued" }));
    expect(roadmapOf(out)).toBe(
      "2. 📦 Stacked, merge the umbrella PR to land it — **A follow-up launches again:** the README flow did nothing.\n   - The fix: hand off with agent:review only.\n\n" +
      "   Later paragraph about #20 (✅ done).\n   [agent-feasible] Work: #85 (📦 stacked).\n3. **Next.** [agent-feasible] Work: #90 (⏳ queued).");
    // Several Work: lines under one item are combined.
    const two = "1. **A.**\n   Work: #12.\n   - more\n\n   Work: #13.";
    expect(roadmapOf(annotateRoadmap(vision(two), st({ 12: "done", 13: "queued" })))).toBe("1. **A.**\n   Work: #12 (✅ done).\n   - more\n\n   Work: #13 (⏳ queued).");
    expect(roadmapOf(annotateRoadmap(vision(two), st({ 12: "done", 13: "done" })))).toStartWith("1. ✅ Done — **A.**");
  });

  test("Work: on its own line or the next line is marked as before", () => {
    const own = "- **Issue I bank.** [agent-feasible]\n\n  Work: #6, #8\n- **Issue II.** [agent-feasible]\n  Work: #9";
    expect(roadmapOf(annotateRoadmap(vision(own), st({ 6: "stacked", 8: "done", 9: "queued" })))).toBe(
      "- 📦 Stacked, merge the umbrella PR to land it — **Issue I bank.** [agent-feasible]\n\n  Work: #6 (📦 stacked), #8 (✅ done)\n- **Issue II.** [agent-feasible]\n  Work: #9 (⏳ queued)");
  });

  test("nested numbered sub-items with refs and a - Work: sub-bullet: only the top-level item is marked", () => {
    const nested = "1. **Logging.** [agent-feasible]\n   1. 📦 Stacked, merge the umbrella PR to land it — meal log #5\n   2. weight chart #6\n   - Work: #5, #6.\n2. **Export.** Work: #7";
    const out = annotateRoadmap(vision(nested), st({ 5: "done", 6: "stacked", 7: "queued" }));
    expect(roadmapOf(out)).toBe(
      "1. 📦 Stacked, merge the umbrella PR to land it — **Logging.** [agent-feasible]\n   1. meal log #5 (✅ done)\n   2. weight chart #6 (📦 stacked)\n   - Work: #5 (✅ done), #6 (📦 stacked).\n2. **Export.** Work: #7 (⏳ queued)");
    expect(annotateRoadmap(out, st({ 5: "done", 6: "stacked", 7: "queued" }))).toBe(out);
  });

  test("the intro paragraph's mentions get badges; nothing outside the Roadmap changes", () => {
    const body = vision("Everything through #12 landed; #15 is stacked. Work: #12 here belongs to no item.\n\n1. **A.** Work: #16");
    const out = annotateRoadmap(body, st({ 3: "done", 7: "done", 12: "done", 15: "stacked", 16: "queued" }));
    expect(roadmapOf(out)).toBe("Everything through #12 (✅ done) landed; #15 (📦 stacked) is stacked. Work: #12 (✅ done) here belongs to no item.\n\n1. **A.** Work: #16 (⏳ queued)");
    expect(out.replace(roadmapOf(out), "")).toBe(body.replace(roadmapOf(body), ""));
  });

  test("the real shape of build-workflow#4's Roadmap", () => {
    const roadmap = [
      "Everything through #83 landed. #85, #88 and #90 are stacked in umbrella #87. Next: #92.",
      "",
      "1. **T3 worktree and `t3/*` branch cleanup:** remove a T3-created worktree only when all of these hold:",
      "   [agent-feasible] [partial] Work: #34, #36, #48, #61.",
      "   - T3's own state shows its thread gone, deleted or archived.",
      "   - the tree is clean",
      "",
      "   Never use `--force` or `-D`.",
      "",
      "   Next, once the live checkout runs #61 for a day or two: check that linked worktrees get pruned.",
      "2. **A follow-up on a task PR launches again:** a task job handed off by adding `agent:review`.",
      "   - The fix: a task hands off with `agent:review` only.",
      "",
      "   [agent-feasible] Work: #85.",
      "3. **A rate-limited Roadmap read doesn't strip every badge:** `reconcileRoadmaps` edited every vision.",
      "   - The fix: throw when the data is null.",
      "",
      "   [agent-feasible] Work: #88.",
      "4. **pr-wait never reports `complete` without the inline review comments:**",
      "   - The fix: a failed inline read counts as a failed read of the PR.",
      "",
      "   [agent-feasible] Work: #90.",
      "5. ✅ Done — **A failed self-update's rollback keeps uncommitted edits:** the owner's directive (#20) says it must never touch uncommitted work.",
      "   [agent-feasible]",
      "6. **A transient failure doesn't permanently reject a self-update commit:** the audit reproduced it.",
      "   [agent-feasible]",
      "7. ✅ Done — **A failing label search raises `tick-failing` even when the pass ends early:** #44 chose \"early ends still complete\".",
      "   [agent-feasible]",
      "8. **Small signal fixes:**",
      "   [agent-feasible]",
      "   - `quota-unknown` stays raised while the pump is paused.",
    ].join("\n");
    const statuses = st({ 20: "done", 44: "done", 34: "done", 36: "done", 48: "done", 61: "done", 85: "stacked", 88: "stacked", 90: "stacked", 92: "queued" });
    const out = roadmapOf(annotateRoadmap(vision(roadmap), statuses)).split("\n");
    const item = (n: number) => out.find((l) => l.match(/^(\d+)\. /)?.[1] === String(n))!;
    const STACKED = "📦 Stacked, merge the umbrella PR to land it — ";
    expect(item(1)).toStartWith("1. 🟡 Partly done — **T3 worktree");
    for (const n of [2, 3, 4]) expect(item(n)).toStartWith(`${n}. ${STACKED}**`);
    for (const n of [5, 6, 7, 8]) expect(item(n)).toMatch(new RegExp(`^${n}\\. \\*\\*`));
    expect(item(5)).toContain("(#20 (✅ done))");
    expect(item(7)).toContain("#44 (✅ done) chose");
    expect(out).toContain("   [agent-feasible] Work: #85 (📦 stacked).");
    expect(out).toContain("   [agent-feasible] [partial] Work: #34 (✅ done), #36 (✅ done), #48 (✅ done), #61 (✅ done).");
    expect(out[0]).toBe("Everything through #83 landed. #85 (📦 stacked), #88 (📦 stacked) and #90 (📦 stacked) are stacked in umbrella #87. Next: #92 (⏳ queued).");
  });

  test("CRLF bodies keep their line endings; bodies without a Roadmap are unchanged", () => {
    const body = vision("1. **A.**\n\n   Work: #12").replace(/\n/g, "\r\n");
    const out = annotateRoadmap(body, st({ 12: "done" }));
    expect(out).toContain("1. ✅ Done — **A.**\r\n\r\n   Work: #12 (✅ done)\r\n");
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    expect(annotateRoadmap("## Log\n#12", st({ 12: "done" }))).toBe("## Log\n#12");
  });

  test("queries batch every repo and parse issue nodes, skipping PRs and missing issues", () => {
    expect(visionQuery(["o/a", "o/b"])).toContain('r1: repository(owner: "o", name: "b") { issues(labels: ["agent:vision"], states: OPEN');
    expect(issuesQuery([{ slug: "o/a", numbers: [12, 15] }])).toContain("i12: issue(number: 12)");
    const m = parseStatuses({
      i12: { state: "CLOSED", stateReason: "COMPLETED", labels: { nodes: [{ name: "agent:improvement" }] } },
      i15: null,
      i7: { state: "OPEN", stateReason: null, labels: { nodes: [{ name: "agent:decision" }] } },
    });
    expect([...m]).toEqual([[12, "done"]]);
  });
});

// reconcileRoadmaps with GitHub faked: two repos, each with a vision issue (#1) whose Roadmap links #12 and PR #74.
describe("reconcileRoadmaps", () => {
  const SLUGS = ["o/a", "o/b"];
  const body = vision("1. **A.** Work: #12, see PR #74");
  const visionsRead: GraphqlResult = {
    data: { r0: { issues: { nodes: [{ number: 1, body }] } }, r1: { issues: { nodes: [{ number: 1, body }] } } },
    errors: [],
  };
  const done = { state: "CLOSED", stateReason: "COMPLETED", labels: { nodes: [{ name: "agent:improvement" }] } };
  /** GitHub's answer to the issues read: #12 merged, #74 a PR (null, with the NOT_FOUND error GitHub gives). */
  const goodIssues = (): GraphqlResult => ({
    data: { r0: { i12: done, i74: null }, r1: { i12: done, i74: null } },
    errors: [
      { type: "NOT_FOUND", path: ["r0", "i74"], message: "Could not resolve to an Issue with the number of 74." },
      { type: "NOT_FOUND", path: ["r1", "i74"], message: "Could not resolve to an Issue with the number of 74." },
    ],
  });
  /** A faked GitHub: the vision read, then the issues read; records every fresh read and edit. */
  const fake = (issues: GraphqlResult, visions: GraphqlResult = visionsRead) => {
    const reads: string[] = [];
    const edits: { slug: string; number: number; body: string }[] = [];
    const queries: string[] = [];
    const io: RoadmapIO = {
      graphql: (q) => (queries.push(q), q.includes("agent:vision") ? visions : issues),
      // The live body differs from the one the vision read saw (a plan turn wrote meanwhile): the edit builds on it.
      readIssue: (slug, number) => (reads.push(`${slug}#${number}`), { body: body.replace("## Log\n", "## Log\n- fresh line\n"), state: "OPEN" }),
      editBody: (slug, number, b) => void edits.push({ slug, number, body: b }),
    };
    return { io, reads, edits, queries };
  };
  const DONE_ITEM = "1. ✅ Done — **A.** Work: #12 (✅ done), see PR #74";

  test("good data: each vision is re-read right before its edit, and the edit badges the fresh body", () => {
    const f = fake(goodIssues());
    expect(reconcileRoadmaps(SLUGS, false, f.io)).toEqual(["o/a#1: roadmap statuses updated", "o/b#1: roadmap statuses updated"]);
    expect(f.queries).toHaveLength(2);
    expect(f.reads).toEqual(["o/a#1", "o/b#1"]);
    expect(f.edits.map((e) => e.slug)).toEqual(["o/a", "o/b"]);
    expect(roadmapOf(f.edits[0].body)).toBe(DONE_ITEM);
    expect(f.edits[0].body).toContain("- fresh line");
  });

  test("a dry run reads and edits nothing", () => {
    const f = fake(goodIssues());
    expect(reconcileRoadmaps(SLUGS, true, f.io)).toEqual(["o/a#1: roadmap would be updated", "o/b#1: roadmap would be updated"]);
    expect([...f.reads, ...f.edits]).toEqual([]);
  });

  test("an issues read with no data (a secondary rate limit) throws and edits nothing", () => {
    const f = fake({ data: null, errors: [] });
    expect(() => reconcileRoadmaps(SLUGS, false, f.io)).toThrow("roadmap issues read returned no data: no data");
    const g = fake({ data: null, errors: [{ message: "You have exceeded a secondary rate limit" }] });
    expect(() => reconcileRoadmaps(SLUGS, false, g.io)).toThrow("roadmap issues read returned no data: You have exceeded a secondary rate limit");
    expect([...f.reads, ...f.edits, ...g.reads, ...g.edits]).toEqual([]);
  });

  test("a vision read with no data throws, before the issues read, and edits nothing", () => {
    const f = fake(goodIssues(), { data: null, errors: [{ message: "Bad gateway" }] });
    expect(() => reconcileRoadmaps(SLUGS, false, f.io)).toThrow("roadmap vision read returned no data: Bad gateway");
    expect(f.queries).toHaveLength(1);
    expect([...f.reads, ...f.edits]).toEqual([]);
  });

  test("a repo whose block is null or missing is left alone; the other is updated", () => {
    for (const r1 of [null, undefined]) {
      const res = goodIssues();
      if (r1 === null) res.data!.r1 = null;
      else delete res.data!.r1;
      const f = fake(res);
      expect(reconcileRoadmaps(SLUGS, false, f.io)).toEqual(["o/a#1: roadmap statuses updated", "o/b#1: roadmap left as is, its issues read failed: no data for the repo"]);
      expect(f.edits.map((e) => e.slug)).toEqual(["o/a"]);
      expect(f.reads).toEqual(["o/a#1"]);
    }
  });

  test("an error that isn't NOT_FOUND in a repo's block skips that repo; one with no path skips every repo", () => {
    const res = goodIssues();
    res.errors.push({ type: "SERVICE_UNAVAILABLE", path: ["r0", "i12"], message: "Something went wrong" });
    const f = fake(res);
    expect(reconcileRoadmaps(SLUGS, false, f.io)).toEqual(["o/a#1: roadmap left as is, its issues read failed: Something went wrong", "o/b#1: roadmap statuses updated"]);
    expect(f.edits.map((e) => e.slug)).toEqual(["o/b"]);

    const all = goodIssues();
    all.errors.push({ message: "Timeout on validation of query" });
    const g = fake(all);
    expect(() => reconcileRoadmaps(SLUGS, false, g.io)).toThrow("roadmap issues read failed: Timeout on validation of query");
    expect([...g.reads, ...g.edits]).toEqual([]);
  });

  test("an error in a repo's vision block skips that repo before the issues read", () => {
    const visions: GraphqlResult = { data: { ...visionsRead.data!, r0: null }, errors: [{ type: "FORBIDDEN", path: ["r0"], message: "Resource not accessible" }] };
    const f = fake({ data: { r0: { i12: done, i74: null } }, errors: [] }, visions);
    expect(reconcileRoadmaps(SLUGS, false, f.io)).toEqual(["o/a: roadmap left as is, its vision read failed: Resource not accessible", "o/b#1: roadmap statuses updated"]);
    // The issues read asks only for o/b, as its r0.
    expect(f.queries[1]).toContain('r0: repository(owner: "o", name: "b")');
    expect(f.queries[1]).not.toContain('name: "a"');
    expect(f.edits.map((e) => e.slug)).toEqual(["o/b"]);
  });

  test("a Roadmap that links no issues skips the status read but still loses a stale marker", () => {
    const stale = vision("1. ✅ Done — **A.** no work filed yet");
    const visions: GraphqlResult = { data: { r0: { issues: { nodes: [{ number: 1, body }] } }, r1: { issues: { nodes: [{ number: 1, body: stale }] } } }, errors: [] };
    const queries: string[] = [];
    const edits: { slug: string; body: string }[] = [];
    const io: RoadmapIO = {
      graphql: (q) => (queries.push(q), q.includes("agent:vision") ? visions : { data: { r0: { i12: done, i74: null } }, errors: [] }),
      readIssue: (slug) => ({ body: slug === "o/a" ? body : stale, state: "OPEN" }),
      editBody: (slug, _n, b) => void edits.push({ slug, body: b }),
    };
    expect(reconcileRoadmaps(SLUGS, false, io)).toEqual(["o/a#1: roadmap statuses updated", "o/b#1: roadmap statuses updated"]);
    // The issues read asks only for o/a, the repo whose Roadmap links issues.
    expect(queries[1]).toContain('r0: repository(owner: "o", name: "a")');
    expect(queries[1]).not.toContain('name: "b"');
    expect(roadmapOf(edits[1].body)).toBe("1. **A.** no work filed yet");

    // With no vision linking anything, there's no issues read at all.
    queries.length = 0;
    const none: GraphqlResult = { data: { r0: { issues: { nodes: [{ number: 1, body: stale }] } } }, errors: [] };
    const io2: RoadmapIO = { ...io, graphql: (q) => (queries.push(q), none) };
    expect(reconcileRoadmaps(["o/b"], false, io2)).toEqual(["o/b#1: roadmap statuses updated"]);
    expect(queries).toHaveLength(1);
  });

  test("a fresh body that links issues the status read didn't ask about is left for the next tick", () => {
    const f = fake(goodIssues());
    f.io.readIssue = (slug) => (f.reads.push(slug), { body: body.replace("see PR #74", "see PR #74\n2. **B.** Work: #15"), state: "OPEN" });
    expect(reconcileRoadmaps(SLUGS, false, f.io)).toEqual([]);
    expect(f.reads).toEqual(["o/a", "o/b"]);
    expect(f.edits).toEqual([]);
  });

  test("reports each repo's outcome: null when its check worked, else what failed", () => {
    const outcomes = (issues: GraphqlResult, visions = visionsRead, over: Partial<RoadmapIO> = {}) => {
      const got: Record<string, string | null> = {};
      try {
        reconcileRoadmaps(SLUGS, false, { ...fake(issues, visions).io, ...over }, (repo, error) => void (got[repo] = error));
      } catch {}
      return got;
    };
    expect(outcomes(goodIssues())).toEqual({ "o/a": null, "o/b": null });
    const oneBad = goodIssues();
    oneBad.errors.push({ type: "SERVICE_UNAVAILABLE", path: ["r0", "i12"], message: "Something went wrong" });
    expect(outcomes(oneBad)).toEqual({ "o/a": "Something went wrong", "o/b": null });
    const editBody = () => {
      throw new Error("HTTP 502 (https://api.github.com/x)");
    };
    expect(outcomes(goodIssues(), visionsRead, { editBody })).toEqual({ "o/a": "HTTP 502 (<url>", "o/b": "HTTP 502 (<url>" });
    // A Roadmap left for the next tick has no outcome, so the pump keeps a failure it has on record.
    const readIssue = (slug: string) => ({ body: slug === "o/a" ? body.replace("see PR #74", "see PR #74\n2. **B.** Work: #15") : body, state: "OPEN" });
    expect(outcomes(goodIssues(), visionsRead, { readIssue })).toEqual({ "o/b": null });
    // A vision read that fails for every repo throws with nothing reported: the pump counts it against them all.
    expect(outcomes(goodIssues(), { data: null, errors: [] })).toEqual({});
    // An issues read that throws counts only against the repos it asked about; o/b has no vision, so its check worked.
    const oneVision: GraphqlResult = { data: { r0: visionsRead.data!.r0, r1: { issues: { nodes: [] } } }, errors: [] };
    expect(outcomes({ data: null, errors: [] }, oneVision)).toEqual({ "o/a": "roadmap issues read returned no data: no data", "o/b": null });
    // A vision block that came back without its list isn't a repo without a vision.
    const noList: GraphqlResult = { data: { r0: visionsRead.data!.r0, r1: { issues: null } }, errors: [] };
    expect(outcomes({ data: { r0: { i12: done, i74: null } }, errors: [] }, noList)).toEqual({ "o/a": null, "o/b": "no data for the repo" });
  });

  test("failedBlocks: NOT_FOUND on an issue node is an answer; on a repo or below the node, any other type, or no path, it's a failure", () => {
    const r = failedBlocks([
      { type: "NOT_FOUND", path: ["r0", "i74"], message: "a PR" },
      { type: "NOT_FOUND", path: ["r1"], message: "repo gone" },
      { type: "INTERNAL", path: ["r2", "i3", "labels"], message: "boom" },
      { type: "INTERNAL", path: ["r2", "i4"], message: "second" },
      // A field below an issue node, nulled with its own error: the issue's status can't be told, so the repo is skipped.
      { type: "NOT_FOUND", path: ["r3", "i12", "labels"], message: "labels gone" },
      { type: "NOT_FOUND", path: ["r4", "issues"], message: "not an issue node" },
    ]);
    expect(r).toEqual({ all: null, repos: new Map([[1, "repo gone"], [2, "boom"], [3, "labels gone"], [4, "not an issue node"]]) });
    expect(failedBlocks([{ message: "no path" }, { message: "later" }]).all).toBe("no path");
    expect(failedBlocks([{ message: "odd path", path: ["query"] }]).all).toBe("odd path");
  });
});
