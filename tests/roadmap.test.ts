import { describe, expect, test } from "bun:test";
import type { GraphqlResult } from "../src/github";
import { annotateRoadmap, failedBlocks, issuesQuery, parseStatuses, reconcileRoadmaps, roadmapRefs, visionQuery, workStatus, type RoadmapIO, type WorkStatus } from "../src/roadmap";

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
    const body = vision("1. **A.** [agent-feasible] #12\n2. **B.** #15, #16\n3. **C.** no work filed yet");
    const out = annotateRoadmap(body, st({ 12: "done", 15: "done", 16: "stacked" }));
    expect(roadmapOf(out)).toBe(
      "1. ✅ Done — **A.** [agent-feasible] #12 (✅ done)\n" +
      "2. 📦 Stacked, merge the umbrella PR to land it — **B.** #15 (✅ done), #16 (📦 stacked)\n" +
      "3. **C.** no work filed yet");
    // Everything outside the Roadmap is untouched.
    expect(out.replace(roadmapOf(out), "")).toBe(body.replace(roadmapOf(body), ""));
  });

  test("open work leaves the item unmarked; decisions and dropped issues don't count", () => {
    const out = annotateRoadmap(vision("1. **A.** #12, #13 [needs owner: #7]\n2. **B.** #14, #20"), st({ 12: "done", 13: "working", 14: "done", 20: "dropped" }));
    expect(roadmapOf(out)).toBe("1. **A.** #12 (✅ done), #13 (🔨 in progress) [needs owner: #7]\n2. ✅ Done — **B.** #14 (✅ done), #20 (✖ dropped)");
  });

  test("a [partial] item is never marked done, only partly done", () => {
    const out = annotateRoadmap(vision("1. **A.** [partial] #12"), st({ 12: "done" }));
    expect(roadmapOf(out)).toBe("1. 🟡 Partly done — **A.** [partial] #12 (✅ done)");
    expect(roadmapOf(annotateRoadmap(vision("1. **A.** [partial] #12"), st({ 12: "queued" })))).toBe("1. **A.** [partial] #12 (⏳ queued)");
  });

  test("re-running is idempotent and replaces stale badges and markers", () => {
    const body = vision("1. **A.** #12\n   continued, also #13\n- **B.** #14");
    const once = annotateRoadmap(body, st({ 12: "stacked", 13: "stacked", 14: "queued" }));
    expect(annotateRoadmap(once, st({ 12: "stacked", 13: "stacked", 14: "queued" }))).toBe(once);
    expect(roadmapOf(once)).toBe("1. 📦 Stacked, merge the umbrella PR to land it — **A.** #12 (📦 stacked)\n   continued, also #13 (📦 stacked)\n- **B.** #14 (⏳ queued)");
    const later = annotateRoadmap(once, st({ 12: "done", 13: "done", 14: "working" }));
    expect(roadmapOf(later)).toBe("1. ✅ Done — **A.** #12 (✅ done)\n   continued, also #13 (✅ done)\n- **B.** #14 (🔨 in progress)");
    // Reopened work takes the marker away again.
    expect(roadmapOf(annotateRoadmap(later, st({ 12: "queued", 13: "done", 14: "working" })))).toBe(
      "1. **A.** #12 (⏳ queued)\n   continued, also #13 (✅ done)\n- **B.** #14 (🔨 in progress)");
  });

  test("a marker the planner wrote on an item without linked work is left alone", () => {
    const body = vision("1. ✅ Done — **A.** shipped by the owner");
    expect(annotateRoadmap(body, st({}))).toBe(body);
  });

  test("CRLF bodies keep their line endings; bodies without a Roadmap are unchanged", () => {
    const body = vision("1. **A.** #12").replace(/\n/g, "\r\n");
    const out = annotateRoadmap(body, st({ 12: "done" }));
    expect(out).toContain("1. ✅ Done — **A.** #12 (✅ done)\r\n");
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
  const body = vision("1. **A.** #12, see PR #74");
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
  const DONE_ITEM = "1. ✅ Done — **A.** #12 (✅ done), see PR #74";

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
