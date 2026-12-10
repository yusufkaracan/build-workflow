import { describe, expect, test } from "bun:test";
import { bucketByLabel, commentChecked, editLabels, ensureLabels, LABELS, labelSearchCommand, searchOpenIssuesByLabels, taskPr, type IssueRef } from "../src/github";
import type { Result } from "../src/sh";

const FIVE = ["agent:decision", "agent:ready", "agent:improvement", "agent:stacked", "agent:paused"];
/** One search result row as `gh search issues --json` prints it. */
const row = (repo: string, number: number, labels: string[]) => ({
  repository: { nameWithOwner: repo }, number, title: `i${number}`, labels: labels.map((name) => ({ name })),
  createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z", url: `https://github.test/${repo}/issues/${number}`,
});

describe("labelSearchCommand", () => {
  test("puts the labels in the query as one OR, not in --label, with room for 200 per label", () => {
    expect(labelSearchCommand("o", FIVE)).toEqual([
      "gh", "search", "issues", "label:agent:decision,agent:ready,agent:improvement,agent:stacked,agent:paused", "--owner", "o", "--state", "open",
      "--json", "repository,number,title,labels,createdAt,updatedAt,url", "--limit", "1000",
    ]);
    expect(labelSearchCommand("o", ["agent:decision"], true)).toEqual([
      "gh", "search", "issues", "label:agent:decision", "--owner", "o", "--state", "open",
      "--json", "repository,number,title,labels,createdAt,updatedAt,url,body", "--limit", "200",
    ]);
    expect(labelSearchCommand("o", FIVE)).not.toContain("--label");
  });

  test("searches a contributor repo's slug with --repo instead of its owner's whole account", () => {
    expect(labelSearchCommand("team/moot", FIVE).slice(4, 6)).toEqual(["--repo", "team/moot"]);
  });

  test("refuses what one search can't hold or a query can't carry unquoted", () => {
    expect(() => labelSearchCommand("o", [])).toThrow("no labels");
    expect(() => labelSearchCommand("o", [...FIVE, "agent:vision"])).toThrow("at most 5 labels");
    expect(() => labelSearchCommand("o", ["needs review"])).toThrow("needs quoting");
    expect(() => labelSearchCommand("o", ["a,b"])).toThrow("needs quoting");
  });
});

describe("bucketByLabel", () => {
  const issue = (number: number, labels: string[]) => ({ repo: "o/a", number, labels }) as IssueRef;

  test("an issue with several of the labels goes into each of their buckets, in result order", () => {
    const both = issue(1, ["agent:improvement", "agent:stacked"]);
    const vision = issue(2, ["agent:vision", "agent:paused"]);
    const stacked = issue(3, ["bug", "agent:stacked"]);
    const b = bucketByLabel([both, vision, stacked], FIVE);
    expect([...b.keys()]).toEqual(FIVE);
    expect(b.get("agent:improvement")).toEqual([both]);
    expect(b.get("agent:stacked")).toEqual([both, stacked]);
    expect(b.get("agent:paused")).toEqual([vision]);
    expect(b.get("agent:decision")).toEqual([]);
    expect(b.get("agent:ready")).toEqual([]);
  });

  test("matches label names the way GitHub's search does, ignoring case", () => {
    expect(bucketByLabel([issue(1, ["Agent:Ready"])], ["agent:ready"]).get("agent:ready")).toHaveLength(1);
  });
});

describe("searchOpenIssuesByLabels", () => {
  test("runs one gh search and splits its rows, more than a page of them, into every label's bucket", () => {
    const cmds: string[][] = [];
    const rows = [
      ...Array.from({ length: 150 }, (_, i) => row("o/a", i + 1, ["agent:stacked"])),
      row("o/b", 500, ["agent:improvement", "agent:stacked"]),
      row("o/b", 501, ["agent:vision", "agent:paused"]),
      row("o/c", 502, ["agent:decision"]),
    ];
    const b = searchOpenIssuesByLabels("o", FIVE, false, (cmd) => (cmds.push(cmd), JSON.stringify(rows)));
    expect(cmds).toEqual([labelSearchCommand("o", FIVE)]);
    expect(b.get("agent:stacked")).toHaveLength(151);
    expect(b.get("agent:stacked")!.at(-1)).toMatchObject({ repo: "o/b", number: 500 });
    expect(b.get("agent:improvement")!.map((i) => i.number)).toEqual([500]);
    expect(b.get("agent:paused")).toEqual([
      { repo: "o/b", number: 501, title: "i501", labels: ["agent:vision", "agent:paused"], createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z", url: "https://github.test/o/b/issues/501" },
    ]);
    expect(b.get("agent:decision")!.map((i) => i.repo)).toEqual(["o/c"]);
    expect(b.get("agent:ready")).toEqual([]);
  });

  test("a combined search that comes back full falls back to one search per label, so a rare label isn't crowded out", () => {
    const cmds: string[][] = [];
    // 1000 stacked issues fill the combined search; the paused vision issue didn't make it in.
    const full = Array.from({ length: 1000 }, (_, i) => row("o/a", i + 1, ["agent:stacked"]));
    const paused = row("o/b", 2000, ["agent:vision", "agent:paused"]);
    const perLabel: Record<string, unknown[]> = { "agent:stacked": full.slice(0, 200), "agent:paused": [paused] };
    const b = searchOpenIssuesByLabels("o", FIVE, false, (cmd) => {
      cmds.push(cmd);
      const query = cmd[3]!.slice("label:".length);
      return JSON.stringify(query.includes(",") ? full : (perLabel[query] ?? []));
    });
    expect(cmds).toEqual([labelSearchCommand("o", FIVE), ...FIVE.map((l) => labelSearchCommand("o", [l]))]);
    expect(b.get("agent:paused")!.map((i) => i.number)).toEqual([2000]);
    expect(b.get("agent:stacked")).toHaveLength(200);
    expect(b.get("agent:decision")).toEqual([]);
  });

  test("one row short of full is trusted as complete", () => {
    let n = 0;
    const rows = Array.from({ length: 999 }, (_, i) => row("o/a", i + 1, ["agent:stacked"]));
    expect(searchOpenIssuesByLabels("o", FIVE, false, () => (n++, JSON.stringify(rows))).get("agent:stacked")).toHaveLength(999);
    expect(n).toBe(1);
  });

  test("a failed search throws, so the pump's pass does", () => {
    const fail = () => {
      throw new Error("HTTP 403: You have exceeded a secondary rate limit");
    };
    expect(() => searchOpenIssuesByLabels("o", FIVE, false, fail)).toThrow("secondary rate limit");
  });
});

/** A fake `gh` that answers each call with the next result, and records the calls. */
function fakeGh(...answers: Partial<Result>[]) {
  const calls: string[][] = [];
  const exec = (cmd: string[]): Result => (calls.push(cmd), { code: 0, stdout: "", stderr: "", ...answers.shift() });
  return { calls, exec };
}
// What gh 2.105 prints for a secondary rate limit, an expired token, and a label the repo doesn't have.
const RATE_LIMIT = { code: 1, stderr: "HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again." };
const BAD_TOKEN = { code: 1, stderr: "HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login" };
const notFound = (label: string) => ({ code: 1, stderr: `failed to update https://github.com/o/r/issues/5: '${label}' not found\nfailed to update 1 issue\n` });

describe("editLabels", () => {
  test("a remove-only edit that fails for any reason but a missing label throws, instead of passing for done", () => {
    for (const fail of [RATE_LIMIT, BAD_TOKEN, { code: 1, stderr: "error connecting to api.github.com" }]) {
      const gh = fakeGh(fail);
      expect(() => editLabels("o/r", 5, [], ["agent:working"], gh.exec)).toThrow(`label edit on o/r#5 failed: ${fail.stderr.split("\n")[0]}`);
      expect(gh.calls).toHaveLength(1);
    }
  });

  test("a remove-only edit of a label the repo doesn't have returns normally; gh succeeds when only the issue lacks it", () => {
    const gh = fakeGh(notFound("agent:working"));
    editLabels("o/r", 5, [], ["agent:working"], gh.exec);
    expect(gh.calls).toEqual([["gh", "issue", "edit", "5", "--repo", "o/r", "--remove-label", "agent:working"]]);
    editLabels("o/r", 5, [], ["agent:working"], fakeGh({ code: 0 }).exec);
  });

  test("one missing label among several doesn't keep the others on the issue: the edit is retried without it", () => {
    const gh = fakeGh(notFound("agent:ready"));
    editLabels("o/r", 5, [], ["agent:working", "agent:ready"], gh.exec);
    expect(gh.calls.map((c) => c.slice(6))).toEqual([["--remove-label", "agent:working", "--remove-label", "agent:ready"], ["--remove-label", "agent:working"]]);
    // The retry's own failure still throws.
    const failing = fakeGh(notFound("agent:ready"), RATE_LIMIT);
    expect(() => editLabels("o/r", 5, [], ["agent:working", "agent:ready"], failing.exec)).toThrow("secondary rate limit");
  });

  test("an edit that adds a label throws on any failure, a missing label included, as before", () => {
    expect(() => editLabels("o/r", 5, ["agent:working"], [], fakeGh(notFound("agent:working")).exec)).toThrow("'agent:working' not found");
    expect(() => editLabels("o/r", 5, ["agent:needs-human"], ["agent:working"], fakeGh(notFound("agent:working")).exec)).toThrow("not found");
    expect(() => editLabels("o/r", 5, ["agent:working"], [], fakeGh(RATE_LIMIT).exec)).toThrow("secondary rate limit");
  });

  test("a missing label that isn't one of the edit's own doesn't count as absent", () => {
    expect(() => editLabels("o/r", 5, [], ["agent:working"], fakeGh(notFound("agent:other")).exec)).toThrow("'agent:other' not found");
  });
});

describe("ensureLabels", () => {
  test("creates (or, with --force, updates) every label and reports success as null", () => {
    const gh = fakeGh();
    expect(ensureLabels("o/r", gh.exec)).toBeNull();
    expect(gh.calls.map((c) => c[3])).toEqual(Object.keys(LABELS));
    for (const c of gh.calls) expect(c).toContain("--force");
  });

  test("reports the first failure, and stops there: what failed one call fails the rest", () => {
    const gh = fakeGh({}, { code: 1, stderr: RATE_LIMIT.stderr + "\nmore detail" });
    expect(ensureLabels("o/r", gh.exec)).toBe(`${Object.keys(LABELS)[1]}: ${RATE_LIMIT.stderr}`);
    expect(gh.calls).toHaveLength(2);
    expect(ensureLabels("o/r", fakeGh({ code: 1 }).exec)).toBe(`${Object.keys(LABELS)[0]}: gh exited 1`);
  });
});

describe("commentChecked", () => {
  test("posts the body on stdin, and throws when gh fails", () => {
    const sent: { cmd: string[]; input: string }[] = [];
    commentChecked("o/r", 5, "🤖 hi", (cmd, opts) => (sent.push({ cmd, input: opts.input }), { code: 0, stdout: "", stderr: "" }));
    expect(sent).toEqual([{ cmd: ["gh", "issue", "comment", "5", "--repo", "o/r", "--body-file", "-"], input: "🤖 hi" }]);
    expect(() => commentChecked("o/r", 5, "x", () => ({ code: 1, stdout: "", stderr: "HTTP 403: Resource not accessible\nmore" }))).toThrow("comment on o/r#5 failed: HTTP 403: Resource not accessible");
  });
});

describe("taskPr (the digest's lookup for a review issue's agent PR, #115)", () => {
  test("asks gh for every PR from agent/task-<n>, any state, and reports the open one or else the newest", () => {
    const gh = fakeGh({ stdout: JSON.stringify([{ number: 120, url: "u120", state: "OPEN", isCrossRepository: true }, { number: 113, url: "https://github.com/o/r/pull/113", state: "CLOSED", isCrossRepository: false }, { number: 90, url: "u90", state: "MERGED", isCrossRepository: false }]) });
    expect(taskPr("o/r", 112, gh.exec)).toEqual({ number: 113, url: "https://github.com/o/r/pull/113", state: "CLOSED" }); // #120 is a fork's branch of the same name
    expect(gh.calls).toEqual([["gh", "pr", "list", "--repo", "o/r", "--head", "agent/task-112", "--state", "all", "--json", "number,url,state,isCrossRepository", "--limit", "11"]]);
  });

  test("none, a failing gh, or output that isn't a list: undefined, so the item stays as it is", () => {
    expect(taskPr("o/r", 5, fakeGh({ stdout: "[]" }).exec)).toBeUndefined();
    for (const fail of [RATE_LIMIT, BAD_TOKEN, { code: 1, stderr: "error connecting to api.github.com" }]) expect(taskPr("o/r", 5, fakeGh(fail).exec)).toBeUndefined();
    expect(taskPr("o/r", 5, fakeGh({ stdout: "not json" }).exec)).toBeUndefined();
    expect(taskPr("o/r", 5, fakeGh({ stdout: "{}" }).exec)).toBeUndefined();
    expect(taskPr("o/r", 5, fakeGh({ code: 124 }).exec)).toBeUndefined(); // what run() returns when the timeout kills gh
  });

  test("more PRs on the branch than read (11 returned for a limit of 10): a closed or merged pick is withheld, an open one isn't", () => {
    const many = (open: boolean) => JSON.stringify(Array.from({ length: 11 }, (_, i) => ({ number: 100 - i, url: `u${100 - i}`, state: open && i === 3 ? "OPEN" : "CLOSED", isCrossRepository: false })));
    expect(taskPr("o/r", 5, fakeGh({ stdout: many(false) }).exec)).toBeUndefined();
    expect(taskPr("o/r", 5, fakeGh({ stdout: many(true) }).exec)).toEqual({ number: 97, url: "u97", state: "OPEN" });
    // Exactly 10: the whole branch was read, so the newest closed one is reported.
    const ten = JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ number: 100 - i, url: `u${100 - i}`, state: "CLOSED", isCrossRepository: false })));
    expect(taskPr("o/r", 5, fakeGh({ stdout: ten }).exec)).toEqual({ number: 100, url: "u100", state: "CLOSED" });

  });
});
