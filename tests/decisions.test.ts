import { afterAll, describe, expect, test } from "bun:test";
import { readConfig } from "../src/config";
import {
  clip, cleanTitle, decisionDue, expandAnswer, hasDecisionComment, leftDecisions, ownerAnswer, parseDecision, recordInVision, renderDecisions, resolveRef, sortDecisions,
  syncAnswers, unrecordedAnswer, type Decision, type IssueFull, type SyncAnswersIO,
} from "../src/decisions";
import type { IssueRef } from "../src/github";
import { selectLaunches, type SelectInput } from "../src/select";
import type { RepoInfo, State } from "../src/store";

const cfg = readConfig(undefined, null, null); // config.json only, not this machine's config or the live owner settings

const BODY = `## Question
Should the phone number stay in the public repo and on the public PDF?

## Options
- **A:** Keep it in both.
- **B:** Remove it from both.
- **C:** Keep it on the PDF only.

## Recommendation
B: keeps personal data out of the public repo.

## Why it matters
Vision: #1, roadmap 10.

## Blocks
#8 and #12

## Context
See main.tex.`;

const VISION = `## What it is
A résumé.

## Roadmap
1. [needs owner: #4] phone number

## Needs the owner
- ❓ #4 Should the phone number stay public?
- ❓ #40 Turkish edition?

## Owner directives
_(empty: write instructions for the agent here)_

## Log
- 2026-10-21: filed #2`;

describe("parseDecision", () => {
  test("reads question, options (relettered), recommendation and blocked issues", () => {
    const d = parseDecision("❓ Phone number?", BODY);
    expect(d.question).toBe("Should the phone number stay in the public repo and on the public PDF?");
    expect(d.options).toEqual(["Keep it in both.", "Remove it from both.", "Keep it on the PDF only."]);
    expect(d.recommendation).toBe("B: keeps personal data out of the public repo.");
    expect(d.blocks).toEqual([8, 12]);
  });
  test("falls back to the title when the body has no Question section", () => {
    expect(parseDecision("❓ [urgent] Redact the public dashboard?", "free text").question).toBe("Redact the public dashboard?");
    expect(cleanTitle("❓ [urgent] X?")).toBe("X?");
  });
  test("'none' under Blocks blocks nothing", () => {
    expect(parseDecision("t", "## Blocks\nnone").blocks).toEqual([]);
  });
});

describe("expandAnswer", () => {
  const opts = ["Keep it in both.", "Remove it from both."];
  test("a bare letter becomes the option it names", () => {
    expect(expandAnswer("b", opts)).toBe("B: Remove it from both.");
    expect(expandAnswer("Option A", opts)).toBe("A: Keep it in both.");
  });
  test("a letter with a remark keeps the remark", () => {
    expect(expandAnswer("B, but only on the PDF", opts)).toBe("B: Remove it from both. — but only on the PDF");
    expect(expandAnswer("A: for now", opts)).toBe("A: Keep it in both. — for now");
  });
  test("an answer that is already expanded is left alone", () => {
    expect(expandAnswer("B: Remove it from both. — but only on the PDF", opts)).toBe("B: Remove it from both. — but only on the PDF");
  });
  test("free text, and letters with no matching option, stay as written", () => {
    expect(expandAnswer("A bit more context please", opts)).toBe("A bit more context please");
    expect(expandAnswer("D", opts)).toBe("D");
    expect(expandAnswer("remove it", opts)).toBe("remove it");
  });
});

describe("recordInVision", () => {
  const d = { number: 4, question: "Should the phone number stay public?", answer: "B: Remove it from both.", date: "2026-10-26" };
  test("adds an Owner decisions section after the directives, drops the Needs-the-owner line, logs it", () => {
    const out = recordInVision(VISION, d);
    expect(out).toContain("## Owner decisions\n\n- **2026-10-26 — you decided (#4):** Should the phone number stay public? → **B: Remove it from both.**\n\n## Log");
    expect(out.indexOf("## Owner directives")).toBeLessThan(out.indexOf("## Owner decisions"));
    expect(out).not.toContain("- ❓ #4 ");
    expect(out).toContain("- ❓ #40 Turkish edition?"); // #40 is not #4
    expect(out).toContain("- 2026-10-21: filed #2\n- 2026-10-26: you decided #4: B: Remove it from both.");
    expect(out).toContain("_(empty: write instructions for the agent here)_"); // directives untouched
  });
  test("is idempotent per decision and appends later ones in order", () => {
    const once = recordInVision(VISION, d);
    expect(recordInVision(once, d)).toBe(once);
    const twice = recordInVision(once, { ...d, number: 40, question: "Turkish edition?", answer: "No" });
    const section = twice.slice(twice.indexOf("## Owner decisions"), twice.indexOf("## Log"));
    expect(section.match(/you decided/g)).toHaveLength(2);
    expect(section.indexOf("(#4)")).toBeLessThan(section.indexOf("(#40)"));
  });
  test("with replace (decide's retry), a changed answer rewrites its entry and is logged; the same answer, or no replace, changes nothing", () => {
    const once = recordInVision(VISION, d);
    expect(recordInVision(once, { ...d, date: "2026-10-27" }, { replace: true })).toBe(once);
    expect(recordInVision(once, { ...d, answer: "A: Keep it in both." })).toBe(once);
    const changed = recordInVision(once, { ...d, answer: "A: Keep it in both.", date: "2026-10-27" }, { replace: true });
    const section = changed.slice(changed.indexOf("## Owner decisions"), changed.indexOf("## Log"));
    expect(section.match(/you decided/g)).toHaveLength(1);
    expect(section).toContain("- **2026-10-27 — you decided (#4):** Should the phone number stay public? → **A: Keep it in both.**");
    expect(changed).toContain("- 2026-10-26: you decided #4: B: Remove it from both.\n- 2026-10-27: you decided #4: A: Keep it in both.");
  });
  test("replaces the placeholder in an existing section and flattens multi-line answers", () => {
    const body = "## Owner decisions\n_(none yet: answers you give to `agent:decision` issues are recorded here)_\n\n## Log\n";
    const out = recordInVision(body, { ...d, answer: "Remove it.\nAlso from the README." });
    expect(out).not.toContain("none yet");
    expect(out).toContain("→ **Remove it. / Also from the README.**");
  });
  test("works on a vision issue with no directives or log section", () => {
    expect(recordInVision("## What it is\nx", d)).toContain("## What it is\nx\n\n## Owner decisions\n\n- **2026-10-26");
  });
});

describe("resolveRef", () => {
  const known = ["omertekin2002/resume", "omertekin2002/SignLoop"];
  test("accepts repo#n (any case), owner/repo#n and issue URLs", () => {
    expect(resolveRef(cfg, "resume#7", known)).toEqual({ repo: "omertekin2002/resume", number: 7 });
    expect(resolveRef(cfg, "signloop#31", known)).toEqual({ repo: "omertekin2002/SignLoop", number: 31 });
    expect(resolveRef(cfg, "omertekin2002/resume#7", known)).toEqual({ repo: "omertekin2002/resume", number: 7 });
    expect(resolveRef(cfg, "https://github.com/omertekin2002/resume/issues/7", known)).toEqual({ repo: "omertekin2002/resume", number: 7 });
  });
  test("rejects anything else", () => {
    expect(() => resolveRef(cfg, "resume 7", known)).toThrow();
    expect(() => resolveRef(cfg, "rm -rf /#1", known)).toThrow();
  });
});

describe("ownerAnswer", () => {
  const c = (author: string, body: string) => ({ author, body, createdAt: "2026-10-26T00:00:00Z" });
  test("takes the owner's latest comment, ignoring agents' 🤖 comments and other people", () => {
    expect(ownerAnswer([c("me", "B please"), c("me", "🤖 noted"), c("someone", "A!")], "me")).toBe("B please");
    expect(ownerAnswer([c("me", "🤖 started")], "me")).toBeNull();
  });
  test("removes only the footer `decide` added, not a line of the answer that looks like one", () => {
    const full = "Keep it.\n\n_@me answered this elsewhere._\n\nDon't delete backups.";
    expect(ownerAnswer([c("me", `**Decision:** ${full}\n\n_@me answered this in the agent digest thread on 2026-10-26._`)], "me")).toBe(full);
  });
  test("ignores the note `decide` posts for another decision, before or after the owner's own comment", () => {
    const note = c("me", "Owner decision on #7 (Ship it?): A: Yes.");
    expect(ownerAnswer([note], "me")).toBeNull();
    expect(ownerAnswer([c("me", "B"), note], "me")).toBe("B");
    expect(ownerAnswer([note, c("me", "B")], "me")).toBe("B");
    expect(ownerAnswer([c("me", "Owner decision on #7 applies here too")], "me")).toBe("Owner decision on #7 applies here too");
  });
  test("unwraps an answer relayed by agentctl decide", () => {
    expect(ownerAnswer([c("me", "**Decision:** B: Remove it.\n\n_@me answered this in the agent digest thread on 2026-10-26._")], "me")).toBe("B: Remove it.");
  });
});

const dec = (repo: string, number: number, over: Partial<Decision> = {}): Decision => ({
  repo, number, title: `❓ q${number}`, labels: ["agent:decision"], createdAt: `2026-10-${10 + number}T00:00:00Z`, url: `https://github.com/${repo}/issues/${number}`,
  question: `q${number}?`, options: [], recommendation: "", blocks: [], urgent: false, ...over,
});

describe("digest decisions", () => {
  test("repos with an urgent decision come first, without repeating repo headers", () => {
    const list = sortDecisions([dec("o/a", 1), dec("o/b", 2), dec("o/a", 3), dec("o/b", 4, { urgent: true })]);
    expect(list.map((d) => `${d.repo}#${d.number}`)).toEqual(["o/b#4", "o/b#2", "o/a#1", "o/a#3"]);
    const text = renderDecisions(list).join("\n");
    expect(text.match(/\*\*b\*\*/g)).toHaveLength(1);
    expect(text).toContain("1. 🔥 **q4?**");
  });
  test("shows options by letter and the agent's suggestion", () => {
    const text = renderDecisions([dec("o/a", 1, { options: ["Keep", "Remove"], recommendation: "B: privacy" })]).join("\n");
    expect(text).toContain("## ❓ Decisions for you (1)");
    expect(text).toContain("   - A: Keep\n   - B: Remove\n   - _Agent suggests:_ B: privacy");
  });
  test("clips long options at a word boundary", () => {
    expect(clip("short")).toBe("short");
    const long = "word ".repeat(60).trim();
    const c = clip(long);
    expect(c.length).toBeLessThanOrEqual(160);
    expect(c.endsWith("word…")).toBe(true);
  });
  test("past the detailed ones, decisions get one line with short options and the suggested letter", () => {
    const list = [dec("o/a", 1, { options: ["Keep"], recommendation: "A" }), dec("o/a", 2, { options: ["Keep it as it is today", "Remove"], recommendation: "B: privacy" })];
    const text = renderDecisions(list, 1).join("\n");
    expect(text).toContain("1. **q1?** ([#1](https://github.com/o/a/issues/1))\n   - A: Keep");
    expect(text).toContain("2. **q2?** ([#2](https://github.com/o/a/issues/2)) — A: Keep it as it is today · B: Remove _(suggests B)_");
  });
  test("says so when nothing is waiting", () => {
    expect(renderDecisions([])).toContain("- nothing to decide");
  });
});

describe("acting on answered decisions", () => {
  const repo = (slug: string): RepoInfo => ({ slug, localPath: `/x/${slug}`, defaultBranch: "main", hasWorkflows: false, pushedAt: "2026-10-01", eligible: true });
  const NOW = Date.parse("2026-10-26T12:00:00Z");
  const base = (over: Partial<SelectInput> = {}): SelectInput => ({
    cfg, now: NOW, slots: 1, repos: [repo("o/a"), repo("o/b")], jobs: [], ready: [], improvements: [], stacked: [],
    pausedRepos: new Set(), planBlocked: new Set(), blockedRepos: new Set(), planAllowed: true, answered: { "o/b": 2 },
    state: { repos: { "o/a": { lastPlannedAt: "2026-10-25T00:00:00Z" }, "o/b": { lastPlannedAt: "2026-10-26T08:00:00Z" } }, plansByDay: {} },
    ...over,
  });
  const capped = { [new Date(NOW).toISOString().slice(0, 10)]: cfg.maxPlansPerDay + 5 };
  test("a repo with answers waiting is planned before one that has waited longer", () => {
    expect(selectLaunches(base()).launches).toEqual([{ mode: "plan", repo: "o/b", reason: "acting on 2 owner decision(s)" }]);
  });
  test("answers to urgent decisions go first", () => {
    const r = selectLaunches(base({ repos: [repo("o/a"), repo("o/b"), repo("o/c")], answered: { "o/b": 2, "o/c": 1 }, answeredUrgent: new Set(["o/c"]) }));
    expect(r.launches.map((l) => l.repo)).toEqual(["o/c"]);
  });
  test("it skips the daily plan cap, while ordinary turns still respect it", () => {
    const state = { ...base().state, plansByDay: capped };
    expect(selectLaunches(base({ state })).launches.map((l) => l.repo)).toEqual(["o/b"]);
    expect(selectLaunches(base({ state, answered: {} })).launches).toEqual([]);
  });
  test("it fills a free slot even while other work is queued; ordinary turns wait for an empty queue", () => {
    const improvements = [{ repo: "o/a", number: 9, title: "x", labels: ["agent:improvement"], createdAt: "2026-10-01T00:00:00Z", url: "u" }];
    expect(selectLaunches(base({ slots: 2, improvements })).launches.map((l) => `${l.mode} ${l.repo}`)).toEqual(["implement o/a", "plan o/b"]);
    expect(selectLaunches(base({ slots: 2, improvements, answered: {} })).launches.map((l) => l.mode)).toEqual(["implement"]);
  });
  test("it still respects quota pacing and the one-plan-at-a-time limit", () => {
    expect(selectLaunches(base({ planAllowed: false })).launches).toEqual([]);
    const running = { id: "j-x-1234", mode: "plan" as const, repo: "o/a", defaultBranch: "main", status: "running" as const, attempt: 1, quotaState: "normal" as const, teamAllowed: false, codexReview: true, createdAt: new Date(NOW - 60_000).toISOString(), notes: [] };
    expect(selectLaunches(base({ slots: 2, jobs: [running] })).launches).toEqual([]);
  });
});

describe("unrecordedAnswer: what a closed decision still has to record", () => {
  const c = (body: string, createdAt: string) => ({ author: "o", body, createdAt });
  const closed = (...comments: IssueFull["comments"]): IssueFull => ({ number: 1, title: "", body: "## Options\n- **A:** Yes.\n- **B:** No.", state: "CLOSED", closedAt: "2026-12-04T10:05:00Z", url: "", labels: [], comments });
  const [before, after] = ["2026-12-04T10:05:00Z", "2026-12-04T10:05:01Z"]; // "Close with comment" gives both the same second
  test("with nothing recorded, the owner's latest comment, also one written after the close", () => {
    expect(unrecordedAnswer(closed(c("B", before)), "o", undefined)).toBe("B");
    expect(unrecordedAnswer(closed(c("B", after)), "o", undefined)).toBe("B");
    expect(unrecordedAnswer(closed(), "o", undefined)).toBeNull();
  });
  test("with an answer recorded, only another one given before the close or relayed by decide", () => {
    expect(unrecordedAnswer(closed(c("a", before)), "o", "A: Yes.")).toBeNull();
    expect(unrecordedAnswer(closed(c("A", before), c("B", before)), "o", "A: Yes.")).toBe("B");
    expect(unrecordedAnswer(closed(c("A", before), c("thanks", after)), "o", "A: Yes.")).toBeNull();
    const relayed = c("**Decision:** A: Yes.\n\n_@o answered this in the agent digest thread on 2026-12-04._", after);
    expect(unrecordedAnswer(closed(c("B", before), relayed), "o", "A: Yes.")).toBeNull();
    expect(unrecordedAnswer(closed(c("B", before), relayed), "o", "B: No.")).toBe("A: Yes.");
    expect(unrecordedAnswer(closed(), "o", "A: Yes.")).toBeNull();
  });
});

describe("syncAnswers: answers written on GitHub", () => {
  const owners = { ...cfg, owners: ["o", "p"] };
  const open = (repo: string, number: number, updatedAt: string) => ({ repo, number, title: `❓ q${number}`, labels: ["agent:decision"], createdAt: updatedAt, updatedAt, url: "" }) as IssueRef;
  /** GitHub faked: o/a#1 answered by the owner, p/b#2 with only an agent's comment. Records every call. */
  function fake() {
    const calls: string[] = [];
    const io: SyncAnswersIO = {
      searchOpenIssues: (owner, label) => (calls.push(`search ${owner} ${label}`), owner === "o" ? [open("o/a", 1, "t1")] : [open("p/b", 2, "t2")]),
      viewIssue: (repo, n) => {
        calls.push(`view ${repo}#${n}`);
        const body = repo === "o/a" ? "B" : "🤖 started";
        return { number: n, title: "", body: "", state: "OPEN", url: "", labels: [], comments: [{ author: "o", body, createdAt: "" }] };
      },
      recordedAnswer: () => undefined,
      decide: (_c, repo, n, answer) => void calls.push(`decide ${repo}#${n}: ${answer}`),
    };
    return { io, calls };
  }
  const run = (state: State, list?: IssueRef[]) => {
    const f = fake();
    return { got: syncAnswers(owners, state, list, f.io), calls: f.calls, seen: state.decisionSeen };
  };

  test("without a list, searches each owner itself, as before", () => {
    const r = run({ repos: {}, plansByDay: {} });
    expect(r.calls).toEqual(["search o agent:decision", "search p agent:decision", "view o/a#1", "decide o/a#1: B", "view p/b#2"]);
    expect(r.got).toEqual(["o/a#1"]);
    expect(r.seen).toEqual({ "o/a#1": "t1", "p/b#2": "t2" });
  });

  test("with the pump's pre-fetched list, searches nothing and records the same answers", () => {
    const state: State = { repos: {}, plansByDay: {}, decisionSeen: { "x/gone#9": "t0" } }; // x isn't an owner
    const r = run(state, [open("o/a", 1, "t1"), open("p/b", 2, "t2")]);
    expect(r.calls).toEqual(["view o/a#1", "decide o/a#1: B", "view p/b#2"]);
    expect(r.got).toEqual(["o/a#1"]);
    // An issue in a repo no longer in scope is forgotten without a look.
    expect(r.seen).toEqual({ "o/a#1": "t1", "p/b#2": "t2" });
    // Nothing changed since: nothing is fetched again.
    expect(run(state, [open("o/a", 1, "t1"), open("p/b", 2, "t2")]).calls).toEqual([]);
  });

  test("an empty pre-fetched list searches nothing", () => {
    expect(run({ repos: {}, plansByDay: {} }, []).calls).toEqual([]);
  });
});

describe("syncAnswers: an answer that fails to record is retried, not dropped", () => {
  const T0 = Date.parse("2026-12-04T10:00:00Z");
  const min = (m: number) => T0 + m * 60_000;
  const at = (m: number) => new Date(min(m)).toISOString();
  const open = (repo: string, number: number, updatedAt = "t1") => ({ repo, number, title: `❓ q${number}`, labels: ["agent:decision"], createdAt: "t0", updatedAt, url: "" }) as IssueRef;
  const issue = (state = "OPEN"): IssueFull => ({ number: 1, title: "", body: "", state, url: "", labels: ["agent:decision"], comments: [{ author: "o", body: "B", createdAt: "" }] });
  const unreadable = new Error("can't read o/a#1: HTTP 502");
  /** o/a#1 answered "B" by the owner. `views` and `decides` are what each call returns or throws, in turn; the last repeats. */
  function fake(views: (IssueFull | Error | null)[], decides: (Error | null)[] = [null], recorded?: string) {
    const calls: string[] = [];
    const logged: string[] = [];
    let v = 0;
    let d = 0;
    const io: SyncAnswersIO = {
      searchOpenIssues: () => [],
      viewIssue: (repo, n) => {
        calls.push(`view ${repo}#${n}`);
        const view = views[Math.min(v++, views.length - 1)];
        if (view instanceof Error) throw view;
        return view;
      },
      recordedAnswer: () => recorded,
      decide: (_c, repo, n) => {
        calls.push(`decide ${repo}#${n}`);
        const e = decides[Math.min(d++, decides.length - 1)];
        if (e) throw e;
      },
      log: (m) => void logged.push(m),
    };
    return { io, calls, logged };
  }
  const owned = { ...cfg, owners: ["o"] };
  const fresh = (): State => ({ repos: {}, plansByDay: {} });

  test("a decide that throws leaves the issue unseen and records the failure; retried 30+ min later, not sooner, and cleared on success", () => {
    const state = fresh();
    const f = fake([issue()], [new Error("gh issue close 1 failed (1): HTTP 502 see https://github.com/x"), null]);
    expect(syncAnswers(owned, state, [open("o/a", 1)], f.io, min(0))).toEqual([]);
    expect(state.decisionSeen).toEqual({});
    expect(state.decisionFailures).toEqual({ "o/a#1": { since: at(0), lastAt: at(0), count: 1, error: "gh issue close 1 failed (1): HTTP 502 see <url>" } });
    expect(f.logged).toEqual(["decision o/a#1: gh issue close 1 failed (1): HTTP 502 see <url> (retrying in 30 min)"]);
    // 29 min later: not due, so not even fetched.
    expect(decisionDue(state, open("o/a", 1), min(29))).toBe(false);
    expect(syncAnswers(owned, state, [open("o/a", 1)], f.io, min(29))).toEqual([]);
    expect(f.calls).toEqual(["view o/a#1", "decide o/a#1"]);
    // 30 min later, with the issue unchanged: retried, recorded, the failure cleared and the key seen.
    expect(decisionDue(state, open("o/a", 1), min(30))).toBe(true);
    expect(syncAnswers(owned, state, [open("o/a", 1)], f.io, min(30))).toEqual(["o/a#1"]);
    expect(f.calls).toEqual(["view o/a#1", "decide o/a#1", "view o/a#1", "decide o/a#1"]);
    expect(state.decisionFailures).toBeUndefined();
    expect(state.decisionSeen).toEqual({ "o/a#1": "t1" });
    expect(decisionDue(state, open("o/a", 1), min(90))).toBe(false);
  });

  test("a failure that repeats counts up from its first time; a change to the issue doesn't bring the retry forward", () => {
    const state = fresh();
    const f = fake([issue()], [new Error("vision edit failed")]);
    syncAnswers(owned, state, [open("o/a", 1)], f.io, min(0));
    expect(decisionDue(state, open("o/a", 1, "t2"), min(10))).toBe(false);
    syncAnswers(owned, state, [open("o/a", 1, "t2")], f.io, min(10));
    syncAnswers(owned, state, [open("o/a", 1, "t2")], f.io, min(31));
    expect(f.calls.filter((c) => c.startsWith("decide"))).toHaveLength(2);
    expect(state.decisionFailures!["o/a#1"]).toEqual({ since: at(0), lastAt: at(31), count: 2, error: "vision edit failed" });
  });

  test("an issue that can't be read is a failure too, retried later, not marked seen", () => {
    const state = fresh();
    const f = fake([unreadable, issue()], [null]);
    expect(syncAnswers(owned, state, [open("o/a", 1)], f.io, min(0))).toEqual([]);
    expect(state.decisionSeen).toEqual({});
    expect(state.decisionFailures!["o/a#1"]).toMatchObject({ count: 1, error: "can't read o/a#1: HTTP 502" });
    expect(syncAnswers(owned, state, [open("o/a", 1)], f.io, min(5))).toEqual([]);
    expect(syncAnswers(owned, state, [open("o/a", 1)], f.io, min(35))).toEqual(["o/a#1"]);
    expect(f.calls).toEqual(["view o/a#1", "view o/a#1", "decide o/a#1"]);
    expect(state.decisionFailures).toBeUndefined();
  });

  const failed = (min: number): State => ({ ...fresh(), decisionFailures: { "o/a#1": { since: at(-60), lastAt: at(min), count: 2, error: "x" } } });
  const seen = (): State => ({ ...fresh(), decisionSeen: { "o/a#1": "t1" } });
  /** One pass over a decision that left the open list; what it called and logged, and that it was forgotten. */
  const left = (f: ReturnType<typeof fake>, state = seen()) => {
    const recorded = syncAnswers(owned, state, [], f.io, min(0));
    expect(state).toEqual({ ...fresh(), decisionSeen: {} });
    // Looked at once: the next pass makes no call for it.
    const calls = [...f.calls];
    expect(syncAnswers(owned, state, [], f.io, min(60))).toEqual([]);
    expect(f.calls).toEqual(calls);
    return { recorded, calls, logged: f.logged };
  };

  test("closed with an unrecorded answer: recorded, whether it left the open list or the search still lists it", () => {
    const both = { recorded: ["o/a#1"], calls: ["view o/a#1", "decide o/a#1"], logged: [] };
    expect(left(fake([issue("CLOSED")]))).toEqual(both);
    expect(left(fake([issue("CLOSED")]), failed(-30))).toEqual(both);
    for (const state of [fresh(), failed(-30)]) {
      const f = fake([issue("CLOSED")]);
      expect(syncAnswers(owned, state, [open("o/a", 1)], f.io, min(0))).toEqual(["o/a#1"]);
      expect(f.calls).toEqual(both.calls);
      expect(state.decisionFailures).toBeUndefined();
    }
  });

  test("closed with its answer already recorded: forgotten without a word", () => {
    expect(left(fake([issue("CLOSED")], [null], "B"))).toEqual({ recorded: [], calls: ["view o/a#1"], logged: [] });
  });

  test("closed without an owner answer: forgotten with one log line", () => {
    const line = "decision o/a#1: closed without an answer from the owner, so nothing is recorded";
    for (const comments of [[], [{ author: "o", body: "🤖 superseded", createdAt: "" }, { author: "x", body: "A", createdAt: "" }]])
      expect(left(fake([{ ...issue("CLOSED"), comments }]))).toEqual({ recorded: [], calls: ["view o/a#1"], logged: [line] });
  });

  test("open again, no longer a decision issue, or gone: forgotten, nothing recorded from this look", () => {
    for (const view of [issue(), { ...issue("CLOSED"), labels: [] }, null])
      expect(left(fake([view]))).toEqual({ recorded: [], calls: ["view o/a#1"], logged: [] });
  });

  const noRepo = new Error("can't read o/a#1: GraphQL: Could not resolve to a Repository with the name 'o/a'. (repository)");
  test("a decision whose repo GitHub doesn't show is retried for 48 h, then given up", () => {
    const state = seen();
    const f = fake([noRepo]);
    for (const m of [0, 30, 48 * 60 - 30]) {
      syncAnswers(owned, state, [], f.io, min(m));
      expect(state.decisionFailures!["o/a#1"]!.since).toBe(at(0));
    }
    syncAnswers(owned, state, [], f.io, min(48 * 60));
    expect(state.decisionFailures).toBeUndefined();
    expect(f.logged.at(-1)).toBe("decision o/a#1: given up after 48 h, its repo is deleted or this login can't read it");
    syncAnswers(owned, state, [], f.io, min(49 * 60));
    expect(f.calls).toHaveLength(4);
  });

  test("the 48 h start when GitHub stops showing the repo, not at an earlier failure of another kind", () => {
    const state: State = { ...fresh(), decisionFailures: { "o/a#1": { since: at(-72 * 60), lastAt: at(-30), count: 9, error: "vision edit failed" } } };
    const f = fake([noRepo, noRepo, unreadable, noRepo]);
    syncAnswers(owned, state, [], f.io, min(0));
    expect(state.decisionFailures!["o/a#1"]).toMatchObject({ since: at(-72 * 60), repoGoneSince: at(0), count: 10 });
    syncAnswers(owned, state, [], f.io, min(60));
    expect(state.decisionFailures!["o/a#1"]!.repoGoneSince).toBe(at(0));
    // Another error in between ends that run, so a later one starts over.
    syncAnswers(owned, state, [], f.io, min(120));
    expect(state.decisionFailures!["o/a#1"]).not.toHaveProperty("repoGoneSince");
    syncAnswers(owned, state, [], f.io, min(49 * 60));
    expect(state.decisionFailures!["o/a#1"]!.repoGoneSince).toBe(at(49 * 60));
  });

  test("a decision that left the open list is looked at before the open ones", () => {
    const f = fake([issue("CLOSED"), issue()], [null]);
    expect(syncAnswers(owned, seen(), [open("o/b", 2)], f.io, min(0))).toEqual(["o/a#1", "o/b#2"]);
  });

  test("access to the repo that comes back before that still records the answer", () => {
    const state = seen();
    const f = fake([noRepo, issue("CLOSED")]);
    syncAnswers(owned, state, [], f.io, min(0));
    expect(syncAnswers(owned, state, [], f.io, min(600))).toEqual(["o/a#1"]);
    expect(state.decisionFailures).toBeUndefined();
  });

  test("one that left the open list and can't be read, or fails to record, is a failure, retried after 30 min", () => {
    for (const f of [fake([unreadable, issue("CLOSED")]), fake([issue("CLOSED")], [new Error("HTTP 502"), null])]) {
      const state = seen();
      expect(syncAnswers(owned, state, [], f.io, min(0))).toEqual([]);
      expect(state.decisionSeen).toEqual({});
      expect(state.decisionFailures!["o/a#1"]).toMatchObject({ count: 1, lastAt: at(0) });
      const calls = f.calls.length;
      expect(leftDecisions(owned, state, [], min(29))).toEqual([{ key: "o/a#1", repo: "o/a", number: 1, due: false }]);
      expect(syncAnswers(owned, state, [], f.io, min(29))).toEqual([]);
      expect(f.calls).toHaveLength(calls);
      expect(syncAnswers(owned, state, [], f.io, min(30))).toEqual(["o/a#1"]);
      expect(state.decisionFailures).toBeUndefined();
    }
  });

  test("what left the list in an excluded repo, or one no longer in scope, is forgotten without a call; the rest stays", () => {
    const state: State = {
      ...fresh(),
      decisionSeen: { "o/x#9": "t0", "gone/r#4": "t0", "o/a#1": "t1" },
      decisionFailures: { "o/x#8": { since: at(-60), lastAt: at(-50), count: 1, error: "x" }, "o/b#2": { since: at(-60), lastAt: at(-5), count: 1, error: "y" } },
    };
    const f = fake([issue()], [null]);
    syncAnswers({ ...owned, exclude: ["O/X"] }, state, [open("o/a", 1), open("o/b", 2)], f.io, min(0));
    expect(f.calls).toEqual([]);
    expect(state.decisionSeen).toEqual({ "o/a#1": "t1" });
    expect(state.decisionFailures).toEqual({ "o/b#2": { since: at(-60), lastAt: at(-5), count: 1, error: "y" } });
  });

  test("an excluded repo's decision is skipped, and its seen key and failure forgotten", () => {
    const state: State = { ...fresh(), decisionSeen: { "o/x#3": "t0" }, decisionFailures: { "o/x#3": { since: at(-60), lastAt: at(-60), count: 1, error: "x" } } };
    const f = fake([issue()], [null]);
    expect(syncAnswers({ ...owned, exclude: ["O/X"] }, state, [open("o/x", 3), open("o/a", 1)], f.io, min(0))).toEqual(["o/a#1"]);
    expect(f.calls).toEqual(["view o/a#1", "decide o/a#1"]);
    expect(state.decisionSeen).toEqual({ "o/a#1": "t1" });
    expect(state.decisionFailures).toBeUndefined();
  });

  test("a failure with an unreadable lastAt is due", () => {
    expect(decisionDue({ decisionFailures: { "o/a#1": { since: "x", lastAt: "garbage", count: 1, error: "" } } }, open("o/a", 1), min(0))).toBe(true);
  });
});

describe("decide: the blocked-issue comment isn't posted twice", () => {
  const c = (author: string, body: string) => ({ author, body, createdAt: "" });
  const A = "Owner decision on #4 (Phone?): A: keep it";
  const B = "Owner decision on #4 (Phone?): B: remove it";
  test("found only as the owner's latest note for that decision, with exactly that text", () => {
    expect(hasDecisionComment([c("o", `${B}\n`)], "O", 4, B)).toBe(true);
    expect(hasDecisionComment([c("o", A)], "o", 4, B)).toBe(false);
    expect(hasDecisionComment([c("o", "Owner decision on #40 (Turkish?): B: remove it")], "o", 4, B)).toBe(false);
    expect(hasDecisionComment([c("someone", B)], "o", 4, B)).toBe(false);
    expect(hasDecisionComment([c("o", `🤖 ${B}`)], "o", 4, B)).toBe(false);
    expect(hasDecisionComment([], "o", 4, B)).toBe(false);
  });
  test("A, then B, then back to A: A is posted again; other comments and other decisions' notes don't count", () => {
    const history = [c("o", A), c("o", B), c("o", "unrelated"), c("o", "Owner decision on #40 (Turkish?): x"), c("someone", A)];
    expect(hasDecisionComment(history, "o", 4, A)).toBe(false);
    expect(hasDecisionComment(history, "o", 4, B)).toBe(true);
    expect(hasDecisionComment([...history, c("o", A)], "o", 4, A)).toBe(true);
  });
});

describe("settling decisions after a plan turn", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const before = process.env.AGENT_HOME;
  process.env.AGENT_HOME = mkdtempSync(join(tmpdir(), "decisions-test-"));
  afterAll(() => {
    if (before === undefined) delete process.env.AGENT_HOME;
    else process.env.AGENT_HOME = before;
  });
  const d = await import("../src/decisions");
  const rec = (number: number) => ({ number, at: "2026-10-26T12:00:00Z", question: `q${number}?`, answer: `a${number}` });
  writeFileSync(join(process.env.AGENT_HOME!, "decisions.json"), JSON.stringify({ repos: { "o/a": { decidedAt: "2026-10-26T12:00:00Z", decided: [rec(1), rec(2)] } } }));
  test("pending decisions are listed for the plan brief", () => {
    expect(d.pendingCounts()).toEqual({ "o/a": 2 });
    expect(d.describePending("o/a")).toBe("- #1 (answered 2026-10-26): q1?\n  → **a1**\n- #2 (answered 2026-10-26): q2?\n  → **a2**");
    expect(d.describePending("o/b")).toBe("none");
  });
  test("handled ones stop being pending; the rest count a turn and drop out after the limit", () => {
    expect(d.settleDecisions("o/a", [1], "job-1")).toEqual({ handled: [1], left: [2] });
    expect(d.pendingCounts()).toEqual({ "o/a": 1 });
    for (let i = 1; i < d.MAX_DECISION_TURNS; i++) d.settleDecisions("o/a", [], `job-${i + 1}`);
    expect(d.pendingCounts()).toEqual({});
  });
  test("an answer recorded after the job's brief (a retry with a changed answer) is neither settled nor counted", () => {
    writeFileSync(join(process.env.AGENT_HOME!, "decisions.json"), JSON.stringify({ repos: { "o/c": { decidedAt: "2026-10-26T12:00:00Z", decided: [
      { ...rec(7), at: "2026-10-26T12:40:00.000Z", answer: "B" }, { ...rec(8), at: "2026-10-26T11:00:00.000Z" }, { ...rec(9), at: "2026-10-26T11:30:00.000Z" },
    ] } } }));
    expect(d.settleDecisions("o/c", [7, 8], "job-x", "2026-10-26T12:00:00.000Z")).toEqual({ handled: [8], left: [9] });
    expect(d.pendingDecisions("o/c")["o/c"]!.map((x) => [x.number, x.answer, x.turns ?? 0])).toEqual([[7, "B", 0], [9, "a9", 1]]);
    // Without a brief time (an older job record), as before.
    expect(d.settleDecisions("o/c", [7], "job-y")).toEqual({ handled: [7], left: [9] });
  });
});
