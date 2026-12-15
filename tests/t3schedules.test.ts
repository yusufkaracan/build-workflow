import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/config";
import type { State } from "../src/store";
import { checkT3Schedules, readT3Schedules, trackT3Schedules, type T3ScheduleReading } from "../src/t3schedules";
import { OLD_DIGEST_PROMPT, repoPrompt, SCHEDULES_TABLE, t3Fixture, type TaskRow } from "./fixtures/t3-schedules-db";

const NOW = Date.parse("2026-12-14T09:00:00Z");
const iso = (min: number) => new Date(NOW + min * 60_000).toISOString();

describe("checkT3Schedules, on a real database", () => {
  const t3 = t3Fixture();
  const check = (...rows: TaskRow[]) => (t3.set(rows), checkT3Schedules({ t3Home: t3.home }));

  test("both as the repo has them: nothing wrong, whatever the time of day, line endings or blank ends", () => {
    expect(check(t3.job(), t3.digest())).toEqual({});
    expect(check(t3.job({ prompt: `\n${repoPrompt("agent-job-prompt.md").trim()}` }), t3.digest({ prompt: `${repoPrompt("digest-prompt.md").replace(/\n/g, "\r\n")}\r\n  ` }))).toEqual({});
  });
  test("the digest prompt from before #131 is outdated", () => {
    expect(check(t3.job(), t3.digest({ prompt: OLD_DIGEST_PROMPT }))).toEqual({ "Agent digest": ["outdated prompt"] });
  });
  test("missing, disabled and wrong type; several problems at once", () => {
    expect(check()).toEqual({ "Agent job": ["missing"], "Agent digest": ["missing"] });
    expect(check(t3.job({ enabled: 0 }), t3.digest({ title: "Agent digest (old)" }))).toEqual({ "Agent job": ["disabled"], "Agent digest": ["missing"] });
    expect(check(t3.job({ schedule_json: '{"type":"interval","everyMs":60000}' }), t3.digest({ enabled: 0, prompt: "x" }))).toEqual({ "Agent job": ["wrong type"], "Agent digest": ["disabled", "outdated prompt"] });
  });
  test("several tasks with one title: fine when one enabled task matches, else the closest one's problems", () => {
    expect(check(t3.digest({ prompt: "old" }), t3.digest({ enabled: 0 }), t3.digest(), t3.job())).toEqual({});
    expect(check(t3.digest({ enabled: 0 }), t3.digest({ prompt: "old" }), t3.job())).toEqual({ "Agent digest": ["outdated prompt"] });
    expect(check(t3.digest({ prompt: "old", schedule_json: '{"type":"once"}' }), t3.digest({ prompt: "old" }), t3.job())).toEqual({ "Agent digest": ["outdated prompt"] });
  });
  test("disabled means that none with the title is switched on, however close the disabled one is", () => {
    expect(check(t3.digest({ enabled: 0 }), t3.digest({ prompt: "old", schedule_json: '{"type":"once"}' }), t3.job())).toEqual({ "Agent digest": ["wrong type", "outdated prompt"] });
    expect(check(t3.digest({ enabled: 0, prompt: "old" }), t3.digest({ enabled: 0 }), t3.job())).toEqual({ "Agent digest": ["disabled"] });
  });
  test("other tasks don't matter, not even malformed ones", () => {
    expect(check(t3.job(), t3.digest(), { title: "Mine", prompt: new Uint8Array([1]), enabled: 7, schedule_json: "{broken" })).toEqual({});
  });

  test("a prompt that isn't text, a schedule that isn't JSON or has no type, an odd enabled: unknown", () => {
    for (const bad of [{ prompt: new Uint8Array([1, 2]) }, { schedule_json: "{broken MARKER" }, { schedule_json: "{}" }, { schedule_json: '{"type":5}' }, { enabled: 2 }, { enabled: "yes" }])
      expect(check(t3.job(), t3.digest(bad))).toBeNull();
  });
  test("no database, not a database, a missing table or column, a locked one: unknown", () => {
    const home = mkdtempSync(join(tmpdir(), "t3-none-"));
    expect(checkT3Schedules({ t3Home: home })).toBeNull();
    mkdirSync(join(home, "userdata"));
    writeFileSync(join(home, "userdata", "statev2.sqlite"), "not a database, but long enough to have a header to look at");
    expect(checkT3Schedules({ t3Home: home })).toBeNull();
    expect(checkT3Schedules({ t3Home: t3Fixture("CREATE TABLE other (x TEXT)").home })).toBeNull();
    for (const col of ["title", "enabled", "prompt", "schedule_json"])
      expect(checkT3Schedules({ t3Home: t3Fixture(SCHEDULES_TABLE.replace(` ${col} `, ` new_${col} `)).home })).toBeNull();
    t3.set([t3.digest()]);
    const db = t3.open();
    db.run("BEGIN EXCLUSIVE");
    try {
      expect(checkT3Schedules({ t3Home: t3.home })).toBeNull();
    } finally {
      db.run("ROLLBACK");
      db.close();
    }
    expect(checkT3Schedules({ t3Home: t3.home })).toEqual({ "Agent job": ["missing"] });
  });
  test("a prompt file that can't be read: unknown", () => {
    const io = { readSchedules: () => [], readPrompt: () => { throw new Error("ENOENT"); } };
    expect(checkT3Schedules({}, io)).toBeNull();
  });

  test("only the compared fields are ever read: no webhook token, secret or signature", () => {
    t3.set([t3.job(), t3.digest()]);
    const rows = readT3Schedules(t3.home);
    expect(rows.map((r) => Object.keys(r).sort())).toEqual([["enabled", "prompt", "title", "type"], ["enabled", "prompt", "title", "type"]]);
    expect(JSON.stringify(rows)).not.toContain("MARKER");
    const src = readFileSync(join(REPO_ROOT, "src", "t3schedules.ts"), "utf8");
    expect(src.match(/new Database\([^)]*\)/g)).toEqual(["new Database(path, { readonly: true })"]);
    expect(src).not.toMatch(/SELECT \*|webhook_(token|secret)/);
  });
});

describe("trackT3Schedules", () => {
  const after = (reading: T3ScheduleReading | null, t3Schedules?: unknown) => {
    const s = { t3Schedules } as Pick<State, "t3Schedules">;
    trackT3Schedules(s, reading, NOW);
    return s;
  };
  test("each problem keeps its own start, and goes when it does", () => {
    const prev = { "Agent digest": { disabled: iso(-60), "wrong type": iso(-30) }, "Agent job": { missing: iso(-90) } };
    expect(after({ "Agent digest": ["disabled", "outdated prompt"] }, prev)).toEqual({ t3Schedules: { "Agent digest": { disabled: iso(-60), "outdated prompt": iso(0) } } });
  });
  test("nothing wrong, or unknown: no record", () => {
    for (const r of [{}, null]) expect(after(r, { "Agent job": { missing: iso(-90) } })).not.toHaveProperty("t3Schedules");
  });
  test("a damaged record starts over", () => {
    for (const prev of ["x", { "Agent job": 5 }, { "Agent job": { missing: "soon" } }]) expect(after({ "Agent job": ["missing"] }, prev)).toEqual({ t3Schedules: { "Agent job": { missing: iso(0) } } });
  });
});

describe("t3/update-schedules.md", () => {
  const text = repoPrompt("update-schedules.md");
  test("names both schedules and their files, updates in place, and prints no URL", () => {
    for (const s of ["Agent job", "Agent digest", "t3/agent-job-prompt.md", "t3/digest-prompt.md", "scheduledTaskId", "t3/control-thread-bootstrap.md", "{{body.job_id}}", "Never print a webhook URL"]) expect(text).toContain(s);
  });
});
