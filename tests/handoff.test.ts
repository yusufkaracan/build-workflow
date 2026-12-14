import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";
import { needsHandoff, readHandoff } from "../src/handoff";
import type { Job } from "../src/store";

type Played = { launches: string[]; rounds: { round: number; launched: string[]; labels: string[]; comments: number }[]; labels: string[]; comments: string[] };

// Five rounds of tick, launch and finish on one issue, 30 minutes apart, over the same fake GitHub (#141).
describe("a job that ends without its hand-off label", () => {
  let out: Record<string, Played>;
  const ONCE = ["implement o/a#1"];
  const WAITS = ["agent:improvement", "agent:needs-human"];
  beforeAll(() => {
    const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "handoff-loop.ts")], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "handoff-test-")) }, stdout: "pipe", stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    out = JSON.parse(p.stdout.toString());
  });

  test("blocked: launches once, then waits for the owner with one note", () => {
    expect(out.blocked).toMatchObject({ launches: ONCE, labels: WAITS, comments: [expect.stringContaining("finished as `blocked`")] });
    expect(out.blockedTask).toMatchObject({ launches: ["task o/a#1"], labels: ["agent:needs-human", "agent:ready"], comments: [expect.any(String)] });
  });
  test("done: launches once, and is marked stacked or, with nothing stacked, waits for the owner", () => {
    expect(out.doneStacked).toMatchObject({ launches: ONCE, labels: ["agent:improvement", "agent:stacked"], comments: [] });
    expect(out.doneNotStacked).toMatchObject({ launches: ONCE, labels: WAITS, comments: [expect.stringContaining("nothing was stacked")] });
  });
  test("with GitHub down or refusing edits, agent:working stays on until a later tick applies the same rule", () => {
    for (const k of ["blockedDown", "blockedEditFails", "doneStackedDown", "doneNotStackedDown"]) {
      const held = { launched: [], labels: ["agent:improvement", "agent:working"], comments: 0 };
      expect([k, out[k].rounds[0].labels, out[k].rounds[1]]).toEqual([k, held.labels, { round: 2, ...held }]);
    }
    expect(out.blockedDown).toMatchObject({ launches: ONCE, labels: WAITS, comments: [expect.stringContaining("round 1")] });
    expect(out.blockedEditFails).toMatchObject({ launches: ONCE, labels: WAITS, comments: [expect.any(String)] });
    expect(out.doneStackedDown).toMatchObject({ launches: ONCE, labels: ["agent:improvement", "agent:stacked"], comments: [] });
    expect(out.doneNotStackedDown).toMatchObject({ launches: ONCE, labels: WAITS, comments: [expect.any(String)] });
  });
  test("the owner removing agent:needs-human launches a new try", () => {
    expect(out.retried.rounds.map((r) => r.launched.length)).toEqual([1, 0, 1, 0, 0]);
    expect(out.retried.comments).toHaveLength(2); // one per job
    expect(out.retriedStaleSearch.rounds.map((r) => r.launched.length)).toEqual([1, 1, 0, 0, 0]);
    // Also when agent:working was still on and the heal had to clear it: the note shows the label was there.
    expect(out.releasedBeforeHeal.rounds.map((r) => r.launched.length)).toEqual([1, 1, 0, 0, 0]);
    expect(out.releasedBeforeHeal.comments).toHaveLength(2);
  });
  test("an owner decision recorded while the job ran releases the issue for one new try", () => {
    for (const k of ["decided", "decidedDown"]) {
      expect([k, out[k].rounds.map((r) => r.launched.length)]).toEqual([k, [1, 1, 0, 0, 0]]);
      expect(out[k].labels).toEqual(WAITS);
    }
  });
  test("a closed issue gets no label, no note and no launch", () => {
    for (const k of ["closed", "closedDown"]) expect([k, out[k].launches, out[k].labels, out[k].comments]).toEqual([k, ONCE, ["agent:improvement"], []]);
  });
});

describe("readHandoff", () => {
  const job = (over: Partial<Job> = {}): Job => ({
    id: "j1", mode: "implement", repo: "o/a", issue: 1, defaultBranch: "main", status: "blocked", attempt: 1, quotaState: "normal", teamAllowed: false, codexReview: true,
    createdAt: "2026-12-01T00:00:00.000Z", startedAt: "2026-12-01T00:30:00.500Z", notes: [], ...over,
  });
  const cfg = { owners: ["Owner"], stackBranch: "agent/improvements" };
  const add = (comments: { author: string; body: string; createdAt: string }[], over: Partial<Job> = {}) =>
    readHandoff(job(over), cfg, { viewIssue: () => ({ state: "OPEN", labels: [], comments }), prsForHead: () => [] }).add;
  const note = "Owner decision on #9 (Which?): A";

  test("applies to blocked jobs with an issue and done implement jobs only", () => {
    const all = (["task", "implement", "plan"] as const).flatMap((mode) =>
      (["launched", "running", "done", "failed", "blocked", "stalled"] as const).filter((status) => needsHandoff(job({ mode, status }))).map((s) => `${mode} ${s}`));
    expect(all).toEqual(["task blocked", "implement done", "implement blocked"]);
    expect(needsHandoff(job({ issue: undefined }))).toBe(false);
  });
  test("only the owner's decision note from the time the job ran counts as a release", () => {
    expect(add([{ author: "owner", body: note, createdAt: "2026-12-01T00:30:00Z" }])).toEqual([]);
    expect(add([{ author: "owner", body: note, createdAt: "2026-12-01T00:29:59Z" }])).toEqual(["agent:needs-human"]);
    expect(add([{ author: "someone", body: note, createdAt: "2026-12-01T00:40:00Z" }])).toEqual(["agent:needs-human"]);
    expect(add([{ author: "owner", body: `🤖 ${note}`, createdAt: "2026-12-01T00:40:00Z" }])).toEqual(["agent:needs-human"]);
  });
  test("a worker's own comment naming the job isn't the hand-off note", () => {
    expect(add([{ author: "owner", body: "🤖 Agent job `j1` started", createdAt: "2026-12-01T00:31:00Z" }])).toEqual(["agent:needs-human"]);
    expect(add([{ author: "owner", body: "🤖 Agent job `j1` finished as `blocked` without…", createdAt: "2026-12-01T00:50:00Z" }])).toEqual([]);
    expect(add([{ author: "someone", body: "🤖 Agent job `j1` finished as `blocked` without…", createdAt: "2026-12-01T00:50:00Z" }])).toEqual(["agent:needs-human"]);
  });
  test("work that landed is marked stacked even when an owner decision came in while the job ran", () => {
    const pr = { number: 5, url: "", state: "MERGED", headRefOid: "", baseRefName: "agent/improvements", headRefName: "agent/imp-1" };
    const comments = [{ author: "owner", body: note, createdAt: "2026-12-01T00:40:00Z" }];
    expect(readHandoff(job({ status: "done" }), cfg, { viewIssue: () => ({ state: "OPEN", labels: [], comments }), prsForHead: () => [pr] })).toMatchObject({ add: ["agent:stacked"] });
  });
});
