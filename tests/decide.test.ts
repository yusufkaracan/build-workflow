import { beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";
import type { DecideResult } from "../src/decisions";

// `decide` and syncAnswers run for real in their own process (tests/fixtures/decide-retry.ts), against a fake `gh`
// (tests/fixtures/fake-gh.ts) first on PATH, so the retry goes through every GitHub step `decide` takes.
type Pass = { recorded: string[]; pending: string[]; state: Record<string, any>; gh: { calls: string[]; lockedCalls?: string[]; issues: Record<string, { state: string; body: string; labels: string[]; comments: { body: string }[] }> } };
type Scenario = Record<"first" | "early" | "retry", Pass> & { digest: { error: string | null; result?: DecideResult; gh: Pass["gh"]; pending: string[] } | null };
type Name = "changed" | "blockedRead" | "visionRead" | "secondRead" | "blockedNote" | "digestAnswer" | "digestLater" | "noSuchBlocked" | "noVision";
/** One pass of a `closing` scenario: what it recorded, the GitHub calls it made, and what it left. `log` is decisions.json's. */
type Look = { recorded: string[]; calls: string[]; state: Record<string, any>; issues: Record<string, { state: string; body: string; labels: string[]; comments: { body: string }[] }>; log: { number: number; answer: string; handledAt?: string; handledBy?: string }[] };
type Closing = "withAnswer" | "machineOff" | "afterFailure" | "failsPartway" | "byHand" | "byDecide" | "changed" | "raced" | "many" | "noAnswer" | "noteAfter" | "noteBefore";
let out: Scenario & Record<Name, Scenario> & { closing: Record<Closing, Record<string, Look>>; stale: string; reconciled: string; reconcileError: string | null; log: string };
const NOTE = "Owner decision on #7 (Ship it?): A: Yes.";
const decided = (pass: Pass) => pass.gh.issues["1"].body.match(/you decided \(#7\)/g)?.length ?? 0;
const notes = (gh: Pass["gh"]) => gh.issues["8"].comments.map((c) => c.body);
beforeAll(() => {
  const bin = mkdtempSync(join(tmpdir(), "fake-gh-bin-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${join(REPO_ROOT, "tests", "fixtures", "fake-gh.ts")}" "$@"\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "decide-retry.ts")], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENT_HOME: mkdtempSync(join(tmpdir(), "decide-test-")), FAKE_GH: mkdtempSync(join(tmpdir(), "fake-gh-")) },
    stdout: "pipe", stderr: "pipe",
  });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  out = JSON.parse(p.stdout.toString());
});

describe("decide, retried by syncAnswers after a later step failed", () => {
  test("the failed pass records a failure, not a seen key; the blocked issue got its comment, the decision stayed open", () => {
    const { first } = out;
    expect(first.recorded).toEqual([]);
    expect(first.state.decisionSeen).toEqual({});
    expect(first.state.decisionFailures["o/a#7"]).toMatchObject({ count: 1, since: "2026-12-04T10:00:00.000Z" });
    expect(first.state.decisionFailures["o/a#7"].error).toContain("HTTP 502: Bad Gateway");
    expect(first.gh.issues["7"].state).toBe("OPEN");
    expect(first.gh.issues["8"].comments.map((c) => c.body)).toEqual(["Owner decision on #7 (Ship it?): A: Yes."]);
    // The decision log is written before the close, so the planner has the answer even though the close failed.
    expect(first.pending).toEqual(["A: Yes."]);
  });

  test("10 min later nothing is fetched; 30 min later the retry records it, without a second comment on the blocked issue", () => {
    expect(out.early.gh.calls).toEqual(out.first.gh.calls);
    const { retry } = out;
    expect(retry.recorded).toEqual(["o/a#7"]);
    expect(retry.state.decisionFailures).toBeUndefined();
    expect(retry.state.decisionSeen).toEqual({ "o/a#7": "t1" });
    expect(retry.gh.issues["7"].state).toBe("CLOSED");
    expect(retry.gh.issues["8"].comments.map((c) => c.body)).toEqual(["Owner decision on #7 (Ship it?): A: Yes."]);
    expect(retry.gh.issues["8"].labels).toEqual([]);
    // The vision issue holds the decision once.
    expect(retry.gh.issues["1"].body.match(/you decided \(#7\)/g)).toHaveLength(1);
  });

  test("no GitHub call runs while decisions.json's lock is held", () => {
    for (const pass of [out, out.changed, out.blockedRead, out.visionRead, out.blockedNote, out.digestLater].flatMap((s) => [s.first, s.retry])) {
      expect(pass.gh.calls.length).toBeGreaterThan(0);
      expect(pass.gh).not.toHaveProperty("lockedCalls");
    }
  });

  test("an answer the owner changed before the retry replaces the first one in the vision issue and is posted on the blocked issue", () => {
    const { retry } = out.changed;
    expect(retry.recorded).toEqual(["o/a#7"]);
    expect(retry.gh.issues["7"].state).toBe("CLOSED");
    expect(retry.gh.issues["8"].comments.map((c) => c.body)).toEqual(["Owner decision on #7 (Ship it?): A: Yes.", "Owner decision on #7 (Ship it?): B: No."]);
    const vision = retry.gh.issues["1"].body;
    expect(vision.match(/you decided \(#7\)/g)).toHaveLength(1);
    expect(vision).toContain("you decided (#7):** Ship it? → **B: No.**");
    expect(out.changed.first.pending).toEqual(["A: Yes."]);
    expect(retry.pending).toEqual(["B: No."]);
  });

  test("a job that writes back the vision with the first answer is reconciled to the logged one", () => {
    expect(out.stale).toContain("you decided (#7):** Ship it? → **A: Yes.**");
    expect(out.reconciled.match(/you decided \(#7\)/g)).toHaveLength(1);
    expect(out.reconciled).toContain("you decided (#7):** Ship it? → **B: No.**");
  });
});

describe("decide, when a GitHub call before the close fails", () => {
  /** The failed pass left the decision open with its failure recorded, and the retry recorded everything once. */
  const retried = (s: Scenario, error: string) => {
    expect(s.first.recorded).toEqual([]);
    expect(s.first.gh.issues["7"].state).toBe("OPEN");
    expect(s.first.gh.issues["8"].labels).toEqual(["agent:needs-human"]);
    expect(s.first.state.decisionFailures["o/a#7"].count).toBe(1);
    expect(s.first.state.decisionFailures["o/a#7"].error).toContain(error);
    expect(s.first.state.decisionFailures["o/a#7"].error).toContain("HTTP 502: Bad Gateway");
    expect(s.early.gh.calls).toEqual(s.first.gh.calls);

    expect(s.retry.recorded).toEqual(["o/a#7"]);
    expect(s.retry.state.decisionFailures).toBeUndefined();
    expect(s.retry.gh.issues["7"].state).toBe("CLOSED");
    expect(s.retry.gh.issues["8"].labels).toEqual([]);
    expect(notes(s.retry.gh)).toEqual([NOTE]);
    expect(decided(s.retry)).toBe(1);
    expect(s.retry.pending).toEqual(["A: Yes."]);
  };

  test("a blocked issue that can't be read is unblocked by the retry", () => {
    retried(out.blockedRead, "can't read o/a#8");
    expect(notes(out.blockedRead.first.gh)).toEqual([]);
  });

  test("no blocked issue is released until every one of them was read and has its note", () => {
    retried(out.secondRead, "can't read o/a#9"); // #8 keeps agent:needs-human until the retry
    expect(notes(out.secondRead.first.gh)).toEqual([NOTE]);
    const second = out.secondRead.retry.gh.issues["9"];
    expect(second.labels).toEqual([]);
    expect(second.comments.map((c) => c.body)).toEqual([NOTE]);
    // The other open decisions are searched right before the labels go, so one filed meanwhile still holds its issues.
    const steps = out.secondRead.retry.gh.calls.slice(out.secondRead.first.gh.calls.length).filter((c) => /^(search|issue (comment|edit) [89])/.test(c)).map((c) => c.split(" ").slice(0, 3).join(" "));
    expect(steps).toEqual(["issue comment 9", expect.stringMatching(/^search issues/), "issue edit 8", "issue edit 9"]);
  });

  test("a vision issue that can't be read gets the decision from the retry", () => {
    retried(out.visionRead, "gh issue list");
    expect(decided(out.visionRead.first)).toBe(0);
    expect(notes(out.visionRead.first.gh)).toEqual([]);
  });

  test("a note that fails to post on the blocked issue is posted by the retry", () => {
    retried(out.blockedNote, "comment on o/a#8 failed");
    expect(notes(out.blockedNote.first.gh)).toEqual([]);
  });

  test("a digest answer that can't be posted on the decision issue changes nothing else", () => {
    const { digest, first } = out.digestAnswer;
    expect(digest!.error).toStartWith("comment on o/a#7 failed: HTTP 502: Bad Gateway. Nothing was recorded");
    expect(digest!.error).toContain('run `agentctl decide o/a#7 "<your answer>"`'); // not a digest number, which may mean another decision by now
    expect(digest!.gh.calls).toEqual(["issue view 7", "issue comment 7"]);
    expect(digest!.gh.issues["7"]).toMatchObject({ state: "OPEN", comments: [] });
    expect(digest!.gh.issues["8"]).toMatchObject({ labels: ["agent:needs-human"], comments: [] });
    // The answer never reached GitHub, so the pump has nothing to record.
    expect(first.recorded).toEqual([]);
    expect(first.pending).toEqual([]);
  });

  test("a digest answer whose later step failed is finished by the next sync from its comment, not posted again", () => {
    const { digest, first } = out.digestLater;
    expect(digest!.error).toContain("can't read o/a#8");
    expect(digest!.gh.issues["7"].state).toBe("OPEN");
    expect(digest!.gh.issues["7"].comments).toHaveLength(1);
    expect(first.recorded).toEqual(["o/a#7"]);
    expect(first.gh.issues["7"].state).toBe("CLOSED");
    expect(first.gh.issues["7"].comments).toEqual(digest!.gh.issues["7"].comments);
    expect(first.gh.issues["8"].labels).toEqual([]);
    expect(notes(first.gh)).toEqual([NOTE]);
    expect(decided(first)).toBe(1);
    expect(first.pending).toEqual(["A: Yes."]);
  });

  test("a number under ## Blocks that doesn't exist is logged and skipped, and the rest is still done", () => {
    const { first } = out.noSuchBlocked;
    expect(first.recorded).toEqual(["o/a#7"]);
    expect(first.gh.issues["7"].state).toBe("CLOSED");
    expect(first.gh.calls).not.toContain("issue comment 99");
    expect(first.gh.issues["8"].labels).toEqual([]);
    expect(notes(first.gh)).toEqual([NOTE]);
    expect(out.log).toContain('decision o/a#7: skipped #99 under "## Blocks": o/a has no such issue');
  });

  test("a repo with no open vision issue still gets its answer recorded, with a note saying so", () => {
    const { error, result, gh, pending } = out.noVision.digest!;
    expect(error).toBeNull();
    expect(result).toMatchObject({ ref: "o/a#7", answer: "A: Yes.", unblocked: [8], note: "no open vision issue to record it in" });
    expect(gh.issues["7"].state).toBe("CLOSED");
    expect(notes(gh)).toEqual([NOTE]);
    expect(pending).toEqual(["A: Yes."]);
  });

  test("reconcileVision throws when the vision issue can't be read", () => {
    expect(out.reconcileError).toContain("HTTP 502: Bad Gateway");
  });
});

describe("a decision the owner closed", () => {
  const N7B = "Owner decision on #7 (Ship it?): B: No.";
  const bodies = (p: Look, n: number) => p.issues[n].comments.map((c) => c.body);
  const answers = (p: Look) => p.log.map((d) => `#${d.number} ${d.answer}`);
  const inVision = (p: Look) => p.issues[1].body.match(/you decided \(#\d+\):\*\* .*/g);
  /** `p` recorded "B" on #7 everywhere, once, without closing the issue again. */
  const recordedB = (p: Look) => {
    expect(p.recorded).toEqual(["o/a#7"]);
    expect(answers(p)).toEqual(["#7 B: No."]);
    expect(inVision(p)).toEqual(["you decided (#7):** Ship it? → **B: No.**"]);
    expect(bodies(p, 8)).toEqual([N7B]);
    expect(p.issues[8].labels).toEqual([]);
    expect(p.calls).not.toContain("issue close 7");
    expect(p.state.decisionFailures).toBeUndefined();
    expect(p.state.decisionSeen).not.toHaveProperty("o/a#7");
  };
  /** Nothing left to do: no GitHub call, nothing recorded. */
  const quiet = (p: Look) => expect([p.recorded, p.calls]).toEqual([[], []]);

  test("with an answer is recorded on the next pass, once, also after the machine was off", () => {
    for (const s of [out.closing.withAnswer, out.closing.machineOff]) {
      expect(s.seen.recorded).toEqual([]);
      expect(s.seen.state.decisionSeen).toHaveProperty("o/a#7");
      recordedB(s.look);
      quiet(s.later);
    }
  });

  test("after an earlier attempt failed is still retried 30 min after that attempt", () => {
    const s = out.closing.afterFailure;
    expect(s.seen.state.decisionFailures["o/a#7"].count).toBe(1);
    quiet(s.early);
    expect(s.early.state.decisionFailures["o/a#7"].count).toBe(1);
    recordedB(s.look);
    quiet(s.later);
  });

  test("whose recording fails partway keeps its failure and is retried after 30 min", () => {
    const s = out.closing.failsPartway;
    expect(s.failed.recorded).toEqual([]);
    expect(s.failed.state.decisionFailures["o/a#7"]).toMatchObject({ count: 1, error: expect.stringContaining("comment on o/a#8 failed") });
    expect(s.failed.issues[8].labels).toEqual(["agent:needs-human"]);
    expect(answers(s.failed)).toEqual([]);
    quiet(s.early);
    recordedB(s.look);
    quiet(s.later);
  });

  test("can be answered by hand with `agentctl decide`, and the pump keeps that answer; once recorded it's refused", () => {
    const s = out.closing.byHand;
    expect(answers(s.look)).toEqual(["#7 A: Yes."]);
    expect(s.look.calls).toEqual(["issue view 7"]);
    expect(s.look.recorded).toEqual([]);
    expect(s.look.issues[8].labels).toEqual([]);
    expect(s.look.state.decisionFailures).toBeUndefined();
    quiet(s.later);
    expect(s.error as unknown as string).toBe("o/a#7 is already closed (decided earlier?)");
  });

  test("by `decide` itself isn't recorded again, even with a later comment, and stays handled", () => {
    const s = out.closing.byDecide;
    expect(s.seen.recorded).toEqual(["o/a#7"]);
    expect(s.look.recorded).toEqual([]);
    expect(s.look.calls).toEqual(["issue view 7"]);
    expect(s.look.log).toEqual([{ ...s.seen.log[0], handledAt: expect.any(String), handledBy: "job-1" }]);
    expect(s.look.issues[1]).toEqual(s.seen.issues[1]);
    quiet(s.later);
  });

  test("with an answer changed since the recorded one gets the new answer", () => {
    const s = out.closing.changed;
    expect(answers(s.seen)).toEqual(["#7 A: Yes."]);
    expect(s.look.recorded).toEqual(["o/a#7"]);
    expect(answers(s.look)).toEqual(["#7 B: No."]);
    expect(inVision(s.look)).toEqual(["you decided (#7):** Ship it? → **B: No.**"]);
    quiet(s.later);
  });

  test("with a changed answer, between the pump's look and the recording, gets the changed one", () => {
    const { look } = out.closing.raced;
    expect(answers(look)).toEqual(["#7 B: No."]);
    expect(bodies(look, 8)).toEqual([N7B]);
  });

  test("isn't recorded again after many other answers", () => {
    const { look } = out.closing.many;
    expect(look.recorded).toEqual([]);
    expect(look.calls).toEqual(["issue view 7"]);
  });

  test("without an answer records nothing, changes nothing and logs one line", () => {
    const s = out.closing.noAnswer;
    expect(s.look.calls).toEqual(["issue view 7"]);
    expect(s.look.recorded).toEqual([]);
    expect(s.look.log).toEqual([]);
    expect(s.look.issues[8].labels).toEqual(["agent:needs-human"]);
    quiet(s.later);
    expect(out.log.match(/decision o\/a#7: closed without an answer from the owner/g)).toHaveLength(1);
  });

  test("leaves its note on a blocked decision, which isn't taken for that one's answer, unlike the owner's comment before or after it", () => {
    const note = "Owner decision on #7 (Ship it?): A: Yes.";
    const { noteAfter, noteBefore } = out.closing;
    expect(noteAfter.noted.recorded).toEqual([]);
    expect(bodies(noteAfter.noted, 9)).toEqual([note]);
    expect(noteAfter.noted.issues[9].state).toBe("OPEN");
    expect(answers(noteAfter.noted)).toEqual(["#7 A: Yes."]);
    expect(noteAfter.look.recorded).toEqual(["o/a#9"]);
    // Both answered before one pass: the note goes on #9 after the owner's comment, and before #9 is looked at.
    expect(bodies(noteBefore.look, 9)).toEqual(["B", note]);
    expect(noteBefore.look.recorded).toEqual(["o/a#7", "o/a#9"]);
    for (const p of [noteAfter.look, noteBefore.look]) {
      expect(answers(p)).toEqual(["#7 A: Yes.", "#9 B: Keep."]);
      expect(p.issues[9].state).toBe("CLOSED");
    }
  });
});
