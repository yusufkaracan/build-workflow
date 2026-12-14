import { describe, expect, test } from "bun:test";
import type { Config } from "../src/config";
import type { GraphqlResult } from "../src/github";
import { ensureUmbrella, readUmbrellaFacts, reconcileUmbrellas, type UmbrellaIO } from "../src/stack";

// The umbrella's GitHub side with GitHub faked: o/a and o/b each have an open umbrella #20 that lists #2 but not #8.
const cfg = { stackBranch: "agent/improvements" } as Config;
const SLUGS = ["o/a", "o/b"];
const REPOS = SLUGS.map((slug) => ({ slug, defaultBranch: "main" }));
const block = () => ({
  labeled: { nodes: [{ number: 2, title: "two" }, { number: 8, title: "eight" }] as any[] | null },
  umbrellas: { nodes: [{ number: 20, url: "https://github.test/pr/20", state: "OPEN", body: "- Closes #2 — two", mergedAt: null as string | null }] },
  stackMerged: { nodes: [{ number: 9, title: "eight", headRefName: "agent/imp-8", mergedAt: "2026-12-10T00:00:00Z" }] },
});
const good = (): { data: Record<string, any>; errors: GraphqlResult["errors"] } => ({ data: { r0: block(), r1: block() }, errors: [] });
const RATE = "gh: You have exceeded a secondary rate limit";

const fake = (answer: GraphqlResult, over: Partial<UmbrellaIO> = {}) => {
  const writes: string[] = [];
  const bodies: string[] = [];
  const io: UmbrellaIO = {
    graphql: () => answer,
    closeIssue: (slug, n) => void writes.push(`close ${slug}#${n}`),
    stackAhead: () => 1,
    visionIssue: () => 1,
    editPr: (slug, n, title, body) => void (writes.push(`edit ${slug}#${n} ${title}`), bodies.push(body)),
    createPr: (slug, base, head, _title, body) => (writes.push(`create ${slug} ${head} -> ${base}`), bodies.push(body), "https://github.test/pr/21"),
    ...over,
  };
  const outcomes: Record<string, string | null> = {};
  return { io, writes, bodies, outcomes, report: (repo: string, error: string | null) => void (outcomes[repo] = error) };
};
/** Answers in which o/a can't be read in full while o/b can, with the reason o/a is given. */
const partial: [string, (a: ReturnType<typeof good>) => void, string][] = [
  ["an error on one list", (a) => ((a.data.r0.labeled = null), a.errors.push({ path: ["r0", "labeled"], message: "Something went wrong" })), "Something went wrong"],
  ["an error on the repo", (a) => ((a.data.r0 = null), a.errors.push({ type: "NOT_FOUND", path: ["r0"], message: "Could not resolve to a Repository" })), "Could not resolve to a Repository"],
  ["a missing block", (a) => delete a.data.r0, "no data for the repo"],
  ...["labeled", "umbrellas", "stackMerged"].flatMap((l): [string, (a: ReturnType<typeof good>) => void, string][] => [
    [`no ${l}`, (a) => (a.data.r0[l] = null), `GitHub returned no complete ${l} list`],
    [`${l} with null nodes`, (a) => (a.data.r0[l].nodes = null), `GitHub returned no complete ${l} list`],
    [`${l} with a null entry`, (a) => a.data.r0[l].nodes.push(null), `GitHub returned no complete ${l} list`],
  ]),
];
const broken = (breakIt: (a: ReturnType<typeof good>) => void) => {
  const a = good();
  breakIt(a);
  return a;
};
/** Answers no repo's facts can be taken from. */
const refused: [string, GraphqlResult, string][] = [
  ["a rate limit without data", { data: null, errors: [{ message: RATE }] }, `umbrella read returned no data: ${RATE}`],
  ["neither data nor errors", { data: null, errors: [] }, "umbrella read returned no data: no data"],
  ["an error without a path", { ...good(), errors: [{ message: "Timeout on validation of query" }] }, "umbrella read failed: Timeout on validation of query"],
];

describe("readUmbrellaFacts", () => {
  test("a clean read gives every repo its facts; empty lists are facts too", () => {
    const a = good();
    a.data.r1 = { labeled: { nodes: [] }, umbrellas: { nodes: [] }, stackMerged: { nodes: [] } };
    const [first, second] = readUmbrellaFacts(SLUGS, cfg, () => a);
    expect(first).toMatchObject({ labeled: [{ number: 2 }, { number: 8 }], umbrellas: [{ number: 20 }], stackedPrs: [{ number: 9, issue: 8 }] });
    expect(second).toEqual({ labeled: [], umbrellas: [], stackedPrs: [] });
  });
  test.each(refused)("%s throws with GitHub's message", (_what, answer, message) => {
    expect(() => readUmbrellaFacts(SLUGS, cfg, () => answer)).toThrow(message);
  });
  test.each(partial)("%s: that repo is unread with the reason, the other keeps its facts", (_what, breakIt, unread) => {
    const [a, b] = readUmbrellaFacts(SLUGS, cfg, () => broken(breakIt));
    expect(a).toEqual({ unread });
    expect(b).toMatchObject({ labeled: [{ number: 2 }, { number: 8 }] });
  });
  test("no repos, no request", () => {
    expect(readUmbrellaFacts([], cfg, () => { throw new Error("no request expected"); })).toEqual([]);
  });
});

describe("reconcileUmbrellas", () => {
  const run = (f: ReturnType<typeof fake>, dryRun = false) => reconcileUmbrellas(REPOS, cfg, dryRun, f.io, f.report);

  test("a clean read refreshes the umbrellas that miss an issue", () => {
    const f = fake(good());
    expect(run(f)).toEqual(SLUGS.map((s) => `${s}: umbrella #20 refreshed to add #8`));
    expect(f.writes).toEqual(SLUGS.map((s) => `edit ${s}#20 🤖 Agent improvements (2 stacked)`));
    expect(f.bodies[0]).toContain("- Closes #2 — two\n- Closes #8 — eight");
    expect(f.outcomes).toEqual({ "o/a": null, "o/b": null });
  });
  test.each(refused)("%s throws, edits nothing and reports no repo", (_what, answer, message) => {
    const f = fake(answer);
    expect(() => run(f)).toThrow(message);
    expect(f.writes).toEqual([]);
    expect(f.outcomes).toEqual({});
  });
  test.each(partial)("%s: that repo is reported and left alone, the other is refreshed", (_what, breakIt, unread) => {
    const f = fake(broken(breakIt));
    const error = `left as is, its stack couldn't be read: ${unread}`;
    expect(run(f)).toEqual([`o/a: umbrella check failed: ${error}`, "o/b: umbrella #20 refreshed to add #8"]);
    expect(f.writes).toEqual(["edit o/b#20 🤖 Agent improvements (2 stacked)"]);
    expect(f.outcomes).toEqual({ "o/a": error, "o/b": null });
  });
  const landed = () => {
    const a = good();
    for (const r of ["r0", "r1"]) Object.assign(a.data[r].umbrellas.nodes[0], { state: "MERGED", mergedAt: "2026-12-11T00:00:00Z" });
    return a;
  };
  test("closes a landed issue; a dry run only says so", () => {
    const f = fake(landed());
    const lines = SLUGS.map((s) => `${s}#8: closed, landed with umbrella #20`);
    expect(run(f)).toEqual(lines);
    expect(f.writes).toEqual(["close o/a#8", "close o/b#8"]);
    const dry = fake(landed());
    expect(run(dry, true)).toEqual(lines);
    expect(dry.writes).toEqual([]);
  });
  test("a failed close or edit is reported for its repo, cleaned, and never as done", () => {
    const fail = (slug: string) => {
      if (slug === "o/a") throw new Error("gh failed (1): HTTP 401 (https://api.github.com/x)\nAuthorization: Bearer MARKER");
    };
    const error = "gh failed (1): HTTP 401 (<url>";
    const f = fake(landed(), { closeIssue: fail });
    expect(run(f)).toEqual([`o/a: umbrella check failed: ${error}`, "o/b#8: closed, landed with umbrella #20"]);
    const g = fake(good(), { editPr: fail });
    expect(run(g)).toEqual([`o/a: umbrella check failed: ${error}`, "o/b: umbrella #20 refreshed to add #8"]);
    expect([f.outcomes, g.outcomes]).toEqual([{ "o/a": error, "o/b": null }, { "o/a": error, "o/b": null }]);
  });
});

describe("ensureUmbrella", () => {
  const ensure = (f: ReturnType<typeof fake>) => ensureUmbrella("o/a", "main", cfg, undefined, f.io);

  test("edits the open umbrella, or opens one, from facts read in full", () => {
    const f = fake(good());
    expect(ensure(f)).toEqual({ number: 20, url: "https://github.test/pr/20", created: false, stacked: 2 });
    const none = good();
    none.data.r0.umbrellas.nodes = [];
    const g = fake(none);
    expect(ensure(g)).toEqual({ number: 21, url: "https://github.test/pr/21", created: true, stacked: 2 });
    expect(g.writes).toEqual(["create o/a agent/improvements -> main"]);
    expect(g.bodies[0]).toContain("Vision and roadmap: #1");
  });
  test("nothing stacked: no PR", () => {
    const f = fake(good(), { stackAhead: () => 0 });
    expect(ensure(f)).toBeNull();
    expect(f.writes).toEqual([]);
  });
  test.each(partial)("%s: throws and writes no PR", (_what, breakIt, unread) => {
    const f = fake(broken(breakIt));
    expect(() => ensure(f)).toThrow(`umbrella PR of o/a left as is, its stack couldn't be read: ${unread}`);
    expect(f.writes).toEqual([]);
  });
  test.each(refused)("%s: throws and writes no PR", (_what, answer, message) => {
    const f = fake(answer);
    expect(() => ensure(f)).toThrow(message);
    expect(f.writes).toEqual([]);
  });
});
