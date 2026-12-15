// An owner answer whose recording fails at one of its GitHub steps, retried by syncAnswers 30 min later, with `decide`
// and its GitHub calls real against the fake `gh` (tests/fixtures/fake-gh.ts) that tests/decide.test.ts puts first on PATH. Prints what each pass returned and left, as JSON.
// A separate process because PATHS is fixed when src/config is first imported.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS, readConfig } from "../../src/config";
import { decide, pendingDecisions, reconcileVision, recordAnswer, settleDecisions, syncAnswers, type DecideResult } from "../../src/decisions";
import type { IssueRef } from "../../src/github";
import type { State } from "../../src/store";

const ghFile = join(process.env.FAKE_GH!, "gh.json");
const DECISION = `## Question\nShip it?\n\n## Options\n- **A:** Yes.\n- **B:** No.\n\n## Recommendation\nA.\n\n## Blocks\n#8\n`;
const gh = () => JSON.parse(readFileSync(ghFile, "utf8"));
const cfg = { ...readConfig(undefined, null, null), owners: ["o"] };
const T0 = Date.parse("2026-12-04T10:00:00Z");

type Options = { fail?: Record<string, number>; between?: () => void; digest?: boolean; vision?: boolean; blocks?: string };
const error = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

/**
 * One decision, o/a#7, answered "A", blocking o/a#8. `fail` (see fake-gh.ts) is what fails, by default one close of #7.
 * `between` runs after the first pass. With `digest`, the answer isn't on the issue: the first attempt is the digest
 * thread's `agentctl decide`, whose error and result are in `digest`, and the first pass follows it.
 */
function scenario({ fail = { "issue close 7": 1 }, between = () => {}, digest = false, vision = true, blocks = "#8" }: Options = {}) {
  rmSync(join(process.env.AGENT_HOME!, "decisions.json"), { force: true });
  writeFileSync(ghFile, JSON.stringify({
    fail,
    calls: [],
    issues: {
      ...(vision && { 1: { number: 1, title: "Vision", body: "## Owner directives\n\n## Log\n- 2026-12-01: started", state: "OPEN", labels: ["agent:vision"], comments: [] } }),
      7: { number: 7, title: "❓ Ship it?", body: DECISION.replace("#8", blocks), state: "OPEN", labels: ["agent:decision"], comments: digest ? [] : [{ author: "o", body: "A" }] },
      8: { number: 8, title: "Blocked", body: "", state: "OPEN", labels: ["agent:needs-human"], comments: [] },
      9: { number: 9, title: "Also blocked", body: "", state: "OPEN", labels: ["agent:needs-human"], comments: [] },
    },
  }));
  const state: State = { repos: {}, plansByDay: {} };
  const open: IssueRef[] = [{ repo: "o/a", number: 7, title: "❓ Ship it?", labels: ["agent:decision"], createdAt: "t0", updatedAt: "t1", url: "" }];
  const pass = (min: number) => {
    const recorded = syncAnswers(cfg, state, open, undefined, T0 + min * 60_000);
    return { recorded, state: structuredClone(state), gh: gh(), pending: (pendingDecisions("o/a")["o/a"] ?? []).map((d) => d.answer) };
  };
  let result: DecideResult | undefined;
  const failed = digest ? error(() => (result = decide(cfg, "o/a", 7, "A", { postAnswer: true, via: "in the agent digest thread" }))) : null;
  const attempt = digest ? { error: failed, result, gh: gh(), pending: (pendingDecisions("o/a")["o/a"] ?? []).map((d) => d.answer) } : null;
  const first = pass(0);
  between();
  return { digest: attempt, first, early: pass(10), retry: pass(30) };
}

/**
 * The same decision, for the owner closing it: `steps` gets what can happen to it between passes. #9 is a decision too
 * ("Delete the old data?"), open and itself blocked. A pass sees the decisions that are open on GitHub then, as the
 * pump's search would, each with its comment count as updatedAt.
 */
function closing(steps: (s: ReturnType<typeof actions>) => void, { fail = {}, blocks = "#8" }: { fail?: Record<string, number>; blocks?: string } = {}) {
  rmSync(join(process.env.AGENT_HOME!, "decisions.json"), { force: true });
  const issue = (number: number, title: string, body: string, labels: string[]) => ({ number, title, body, state: "OPEN", labels, comments: [] });
  writeFileSync(ghFile, JSON.stringify({
    fail,
    calls: [],
    issues: {
      1: issue(1, "Vision", "## Owner directives\n\n## Log\n- 2026-12-01: started", ["agent:vision"]),
      7: issue(7, "❓ Ship it?", DECISION.replace("#8", blocks), ["agent:decision"]),
      8: issue(8, "Blocked", "", ["agent:needs-human"]),
      9: issue(9, "❓ Delete the old data?", "## Options\n- **A:** Delete.\n- **B:** Keep.\n", ["agent:decision", "agent:needs-human"]),
    },
  }));
  const a = actions();
  steps(a);
  return a.passes;
}
function actions() {
  const state: State = { repos: {}, plansByDay: {} };
  const passes: Record<string, unknown> = {};
  const change = (f: (issues: Record<string, any>) => void) => {
    const db = gh();
    f(db.issues);
    writeFileSync(ghFile, JSON.stringify(db));
  };
  return {
    passes,
    /** One sync `min` minutes in, kept as `name` with only the GitHub calls it made. */
    pass(name: string, min: number) {
      const before = gh().calls.length;
      const open = Object.values(gh().issues as Record<string, any>).filter((i) => i.state === "OPEN" && i.labels.includes("agent:decision"))
        .map((i): IssueRef => ({ repo: "o/a", number: i.number, title: i.title, labels: i.labels, createdAt: "t0", updatedAt: `${i.comments.length} comments`, url: "" }));
      const recorded = syncAnswers(cfg, state, open, undefined, T0 + min * 60_000);
      const db = gh();
      passes[name] = { recorded, calls: db.calls.slice(before), state: structuredClone(state), issues: db.issues, log: this.decisions() };
    },
    decisions: () => {
      const f = join(process.env.AGENT_HOME!, "decisions.json");
      return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")).repos["o/a"].decided : [];
    },
    comment: (n: number, body: string, createdAt = new Date().toISOString()) => change((is) => is[n].comments.push({ author: "o", body, createdAt })),
    close: (n: number) => change((is) => Object.assign(is[n], { state: "CLOSED", closedAt: new Date().toISOString() })),
    /** `decide` as the pump calls it, with the answer it read before the issue changed. */
    decideStale: (n: number, answer: string) => void decide(cfg, "o/a", n, answer, { postAnswer: false, via: "on GitHub" }),
    decide: (n: number, answer: string) => (passes.error = error(() => decide(cfg, "o/a", n, answer, { postAnswer: true, via: "in the agent digest thread" }))),
    settle: (n: number) => settleDecisions("o/a", [n], "job-1"),
  };
}

// The owner changes the answer to B after the failed attempt (the issue's updatedAt moves with it).
const changed = scenario({ between: () => {
  const db = gh();
  db.issues[7].comments.push({ author: "o", body: "B" });
  writeFileSync(ghFile, JSON.stringify(db));
} });
// A job that read the vision issue before the retry writes back the first answer: reconciling puts the logged one back.
const db = gh();
const stale = changed.first.gh.issues[1].body;
db.issues[1].body = stale;
writeFileSync(ghFile, JSON.stringify(db));
reconcileVision("o/a", Date.now() - T0 + 86_400_000);
const reconciled = gh().issues[1].body;
// The same write-back, but the vision can't be read.
writeFileSync(ghFile, JSON.stringify({ ...db, fail: { "issue list --label": 1 } }));
const reconcileError = error(() => reconcileVision("o/a", Date.now() - T0 + 86_400_000));

console.log(JSON.stringify({
  ...scenario(), changed, stale, reconciled, reconcileError,
  blockedRead: scenario({ fail: { "issue view 8": 1 } }),
  visionRead: scenario({ fail: { "issue list --label": 1 } }),
  secondRead: scenario({ fail: { "issue view 9": 1 }, blocks: "#8, #9" }),
  blockedNote: scenario({ fail: { "issue comment 8": 1 } }),
  digestAnswer: scenario({ digest: true, fail: { "issue comment 7": 1 } }),
  digestLater: scenario({ digest: true, fail: { "issue view 8": 1 } }),
  noSuchBlocked: scenario({ fail: {}, blocks: "#99, #8" }),
  noVision: scenario({ fail: {}, vision: false, digest: true }),
  closing: {
    withAnswer: closing((s) => (s.pass("seen", 0), s.comment(7, "B"), s.close(7), s.pass("look", 10), s.pass("later", 60))),
    machineOff: closing((s) => (s.pass("seen", 0), s.comment(7, "B"), s.close(7), s.pass("look", 3 * 24 * 60), s.pass("later", 3 * 24 * 60 + 10))),
    afterFailure: closing((s) => (s.comment(7, "B"), s.pass("seen", 0), s.close(7), s.pass("early", 10), s.pass("look", 30), s.pass("later", 40)), { fail: { "issue view 8": 1 } }),
    failsPartway: closing((s) => (s.pass("seen", 0), s.comment(7, "B"), s.close(7), s.pass("failed", 10), s.pass("early", 20), s.pass("look", 40), s.pass("later", 80)), { fail: { "issue comment 8": 1 } }),
    // The fault's `agentctl decide`, here with another answer than the one on the issue: the pump doesn't go back to that one.
    byHand: closing((s) => (s.pass("seen", 0), s.comment(7, "B"), s.close(7), s.pass("failed", 10), s.decide(7, "A"), s.pass("look", 40), s.pass("later", 80), s.decide(7, "B")), { fail: { "issue comment 8": 1 } }),
    byDecide: closing((s) => (s.comment(7, "A"), s.pass("seen", 0), s.settle(7), s.comment(7, "thanks!", "2099-01-01T00:00:00Z"), s.pass("look", 10), s.pass("later", 60))),
    // The first answer was recorded but the close failed; the owner then changed it while closing.
    changed: closing((s) => (s.comment(7, "A"), s.pass("seen", 0), s.comment(7, "B"), s.close(7), s.pass("look", 30), s.pass("later", 60)), { fail: { "issue close 7": 1 } }),
    // Between the pump's look and `decide`'s own read, the owner changed the answer and closed the issue.
    raced: closing((s) => (s.comment(7, "A"), s.comment(7, "B"), s.close(7), s.decideStale(7, "A"), s.pass("look", 10))),
    // 31 answers recorded for the repo before the pump looks at the first one again.
    many: closing((s) => {
      s.comment(7, "A");
      s.pass("seen", 0);
      for (let n = 100; n < 131; n++) recordAnswer("o/a", { number: n, question: "q", answer: "a" });
      s.pass("look", 10);
    }),
    noAnswer: closing((s) => (s.pass("seen", 0), s.comment(7, "🤖 No longer needed."), s.close(7), s.pass("look", 10), s.pass("later", 60))),
    noteAfter: closing((s) => (s.comment(7, "A"), s.pass("seen", 0), s.pass("noted", 10), s.comment(9, "B"), s.pass("look", 20)), { blocks: "#9" }),
    noteBefore: closing((s) => (s.pass("seen", 0), s.comment(7, "A"), s.comment(9, "B"), s.pass("look", 10)), { blocks: "#9" }),
  },
  log: existsSync(join(PATHS.logs, "pump.log")) ? readFileSync(join(PATHS.logs, "pump.log"), "utf8") : "",
}));
