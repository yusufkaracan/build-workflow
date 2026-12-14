import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";

// finish() reads and writes jobs and state, so it runs in its own process on a scratch state folder.
describe("finishing a job", () => {
  let out: Record<string, any>;
  const names = (id: string) => out[id].calls.map((c: string) => c.split(" ")[0]);
  beforeAll(() => {
    const p = Bun.spawnSync(["bun", join(REPO_ROOT, "tests", "fixtures", "job-finish.ts")], {
      env: { ...process.env, AGENT_HOME: mkdtempSync(join(tmpdir(), "finish-test-")) }, stdout: "pipe", stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    out = JSON.parse(p.stdout.toString());
  });

  test("a job already done, failed or blocked is left as it was: no labels, no workspace removal, no kick", () => {
    for (const s of ["done", "failed", "blocked"]) {
      const r = out[`already-${s}`];
      expect(r.text).toBe(`job already-${s} was already finished (${s})`);
      expect(r.job).toEqual({ status: s, summary: `was ${s}`, filedIssue: null, filedIssues: null, finishedAt: "2026-12-01T01:00:00.000Z" });
      expect(r.calls).toEqual([]);
    }
  });
  test("a stalled job can still be finished, with a note that the pump had already marked it", () => {
    const r = out["was-stalled"];
    expect(r.text).toBe("job was-stalled finished as done (note: the pump had already marked it stalled; its issue may have been retried)");
    expect(r.job).toMatchObject({ status: "done", summary: "late but done" });
    expect(r.calls).toEqual(["labels o/a#2 + -agent:working", "reconcileVision o/a", "removeWorkspace was-stalled", "kick"]);
  });
  test("a plan job records the highest filed issue; only a non-done finish puts the repo on cooldown", () => {
    expect(out.repos["o/p1"]).toEqual({ lastPlanIssue: 15 });
    expect(out.repos["o/p2"].lastPlanIssue).toBe(20);
    expect(out.repos["o/p3"].lastPlanIssue).toBeUndefined();
    for (const id of ["plan-blocked", "plan-failed"]) {
      const repo = id === "plan-blocked" ? "o/p2" : "o/p3";
      const until = Date.parse(out.repos[repo].cooldownUntil);
      expect(until).toBeGreaterThanOrEqual(out[id].before + 6 * 3_600_000);
      expect(until).toBeLessThanOrEqual(out[id].after + 6 * 3_600_000);
    }
  });
  test("a plan job settles the decisions it handled unless it failed, and reconciles the vision", () => {
    expect(out["plan-done"].calls).toEqual(["settleDecisions o/p1 [3,4] plan-done", "reconcileVision o/p1", "removeWorkspace plan-done", "kick"]);
    expect(out["plan-done"].text).toBe("job plan-done finished as done · decisions acted on: #3, #4; still pending: #9");
    // Settled against the time the job got its brief, so an answer recorded later stays pending.
    expect(out["plan-done"].briefedAt).toBe("2026-12-01T00:30:00.000Z");
    expect(out["plan-blocked"].calls).toContain("settleDecisions o/p2 [5] plan-blocked");
    expect(names("plan-failed")).toEqual(["reconcileVision", "removeWorkspace", "kick"]);
    expect(out["plan-failed"].text).toBe("job plan-failed finished as failed");
  });
  test("filedIssue is the first filed issue; filedIssues only when more than one was filed", () => {
    expect(out["plan-done"].job).toMatchObject({ filedIssue: 12, filedIssues: [12, 15, 13] });
    expect(out["plan-blocked"].job).toMatchObject({ filedIssue: 20, filedIssues: null });
    expect(out["plan-failed"].job).toMatchObject({ filedIssue: null, filedIssues: null });
  });
  test("a failure below maxAttempts only frees the issue", () => {
    expect(out["impl-failed-1"].calls).toEqual(["labels o/a#11 + -agent:working", "reconcileVision o/a", "removeWorkspace impl-failed-1", "kick"]);
  });
  test("a failure at maxAttempts hands the issue to the owner with a comment", () => {
    expect(out["impl-failed-12"].calls).toEqual([
      "labels o/a#12 +agent:needs-human -agent:working",
      "comment o/a#12 🤖 Agent job `impl-failed-12` failed: tests broke again\n\nThat was attempt 2 of 2, so the pipeline has stopped retrying. Remove `agent:needs-human` to let it try again.",
      "reconcileVision o/a",
      "removeWorkspace impl-failed-12",
      "kick",
    ]);
  });
  test("a refused launch on the same issue doesn't count toward maxAttempts", () => {
    expect(out["impl-failed-13"].calls[0]).toBe("labels o/a#13 + -agent:working");
    expect(names("impl-failed-13")).not.toContain("comment");
  });
  test("done and blocked only free the issue", () => {
    for (const [id, n] of [["impl-done", 14], ["impl-blocked", 15]] as const) {
      expect(out[id].calls).toEqual([`labels o/a#${n} + -agent:working`, "reconcileVision o/a", `removeWorkspace ${id}`, "kick"]);
      expect(out[id].job.status).toBe(id.slice(5));
    }
  });
  test("a task job finishing done without the hand-off drops the old agent:ready", () => {
    expect(out["task-done"].calls).toEqual(["view o/t#1", "labels o/t#1 + -agent:working,agent:ready", "removeWorkspace task-done", "kick"]);
  });
  test("an issue that can't be read keeps agent:ready (it may be a follow-up request), and agent:working still goes", () => {
    expect(out["task-unreadable"].calls).toEqual(["view o/t#6", "labels o/t#6 + -agent:working", "removeWorkspace task-unreadable", "kick"]);
    expect(out["task-view-throws"].calls).toEqual(["view o/t#7", "labels o/t#7 + -agent:working", "removeWorkspace task-view-throws", "kick"]);
    expect(out.log).toContain("finish task-view-throws: couldn't read o/t#7: Unexpected token < in JSON");
  });
  test("after the hand-off (agent:review), agent:ready is the owner's follow-up request, so finishing keeps it", () => {
    expect(out["task-handed-off"].calls).toEqual(["view o/t#4", "labels o/t#4 + -agent:working", "removeWorkspace task-handed-off", "kick"]);
    expect(out["task-follow-up-asked"].calls).toEqual(["view o/t#5", "labels o/t#5 + -agent:working", "removeWorkspace task-follow-up-asked", "kick"]);
  });
  test("a task job finishing blocked or failed keeps agent:ready without reading the issue, and none touches the vision issue", () => {
    expect(out["task-blocked"].calls).toEqual(["labels o/t#2 + -agent:working", "removeWorkspace task-blocked", "kick"]);
    expect(out["task-failed"].calls).toEqual(["labels o/t#3 + -agent:working", "removeWorkspace task-failed", "kick"]);
  });
  test("a worktree that can't be deleted is logged, and the rest of finishing still happens", () => {
    const r = out["rm-fails"];
    expect(r.text).toBe("job rm-fails finished as done");
    expect(r.job).toMatchObject({ status: "done", summary: "stacked anyway" });
    expect(r.calls).toEqual(["labels o/a#16 + -agent:working", "reconcileVision o/a", "removeWorkspace rm-fails", "kick"]);
    expect(out.log).toContain("finish rm-fails: workspace removal failed: EACCES: permission denied");
    expect(out.log).toContain("finished rm-fails: done — stacked anyway");
    expect(out["rm-fails-plan"].text).toBe("job rm-fails-plan finished as blocked · decisions acted on: none; still pending: #9");
    expect(out["rm-fails-plan"].calls).toEqual(["settleDecisions o/p4 [] rm-fails-plan", "reconcileVision o/p4", "removeWorkspace rm-fails-plan", "kick"]);
    expect(out.repos["o/p4"].lastPlanIssue).toBe(30);
    expect(out.repos["o/p4"].cooldownUntil).toBeString();
    expect(out.log).toContain("finished rm-fails-plan: blocked — filed one");
  });
  test("a vision issue that can't be read is logged, and the rest of finishing still happens", () => {
    const r = out["vision-unreadable"];
    expect(r.text).toBe("job vision-unreadable finished as done");
    expect(r.calls).toEqual(["labels o/a#17 + -agent:working", "reconcileVision o/a", "removeWorkspace vision-unreadable", "kick"]);
    expect(out.log).toContain("finish vision-unreadable: vision reconcile failed: gh issue list failed (1): HTTP 502: Bad Gateway");
  });
  test("every real finish removes the workspace and kicks the pump exactly once", () => {
    for (const [id, r] of Object.entries(out)) {
      if (id === "repos" || id === "log" || id.startsWith("already-")) continue;
      expect(r.calls.filter((c: string) => c === "kick")).toHaveLength(1);
      expect(r.calls.filter((c: string) => c === `removeWorkspace ${id}`)).toHaveLength(1);
    }
  });
});
