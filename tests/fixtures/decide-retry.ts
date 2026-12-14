// An owner answer whose recording fails at one of its GitHub steps, retried by syncAnswers 30 min later, with `decide`
// and its GitHub calls real against the fake `gh` (tests/fixtures/fake-gh.ts) that tests/decide.test.ts puts first on PATH. Prints what each pass returned and left, as JSON.
// A separate process because PATHS is fixed when src/config is first imported.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS, readConfig } from "../../src/config";
import { decide, pendingDecisions, reconcileVision, syncAnswers, type DecideResult } from "../../src/decisions";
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
  log: existsSync(join(PATHS.logs, "pump.log")) ? readFileSync(join(PATHS.logs, "pump.log"), "utf8") : "",
}));
