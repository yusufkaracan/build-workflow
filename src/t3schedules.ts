// The two T3 schedules the pipeline runs on, compared with this checkout's t3/ files. T3 keeps its own copy of each
// prompt, made when the schedule was created, so a merged prompt change isn't live until that copy is updated, and a
// schedule that was deleted or switched off fails without a word. The pump compares them once per pass and records what
// is wrong for the `t3-schedule` fault (src/faults.ts). Read-only: T3's database is never written, nothing is held, and
// the fix is the owner's (t3/update-schedules.md).
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, type Config } from "./config";
import type { State } from "./store";
import { t3HomeOf } from "./t3worktrees";

/** What each schedule must be, by its title in T3, as t3/control-thread-bootstrap.md creates it. `prompt` is its file in this repo. */
export const T3_SCHEDULES = {
  "Agent job": { type: "webhook", prompt: "t3/agent-job-prompt.md" },
  "Agent digest": { type: "fixed_time", prompt: "t3/digest-prompt.md" },
} as const;
export type T3ScheduleTitle = keyof typeof T3_SCHEDULES;
export const T3_SCHEDULE_TITLES = Object.keys(T3_SCHEDULES) as T3ScheduleTitle[];

export const T3_SCHEDULE_PROBLEMS = ["missing", "disabled", "wrong type", "outdated prompt"] as const;
export type T3ScheduleProblem = (typeof T3_SCHEDULE_PROBLEMS)[number];

/** One of T3's scheduled tasks, reduced to what is compared. */
export type T3ScheduleRow = { title: string; enabled: boolean; type: string; prompt: string };
/** What is wrong with each schedule that isn't fine: empty when both are. */
export type T3ScheduleReading = Partial<Record<T3ScheduleTitle, T3ScheduleProblem[]>>;
/** state.json's record: since when each problem has been there. Never any prompt text. */
export type T3ScheduleState = Partial<Record<T3ScheduleTitle, Partial<Record<T3ScheduleProblem, string>>>>;

/**
 * T3's tasks with our two titles, from `<t3Home>/userdata/statev2.sqlite`, opened read-only. The columns are named, and
 * only `type` is taken out of `schedule_json`, inside SQLite: the table also holds the webhook's token and secret, which
 * must never be read. The schema isn't a contract: anything missing, locked or malformed throws.
 */
export function readT3Schedules(t3Home: string): T3ScheduleRow[] {
  const path = join(t3Home, "userdata", "statev2.sqlite");
  if (!existsSync(path)) throw new Error("T3's database not found");
  const db = new Database(path, { readonly: true });
  try {
    const rows = db
      .query(`SELECT title, enabled, prompt, json_extract(schedule_json, '$.type') AS type FROM scheduled_tasks WHERE title IN (${T3_SCHEDULE_TITLES.map(() => "?").join(", ")})`)
      .all(...T3_SCHEDULE_TITLES) as Record<keyof T3ScheduleRow, unknown>[];
    return rows.map(({ title, enabled, type, prompt }) => {
      if (typeof title !== "string" || typeof type !== "string" || typeof prompt !== "string" || (enabled !== 0 && enabled !== 1)) throw new Error("a scheduled task isn't in the form we know");
      return { title, enabled: enabled === 1, type, prompt };
    });
  } finally {
    db.close();
  }
}

const normalized = (prompt: string) => prompt.replace(/\r\n?/g, "\n").trim();

/**
 * Compare T3's tasks with what the repo expects. A schedule is fine when one enabled task with its title matches;
 * otherwise the problems are those of the closest one: an enabled one before any disabled one, then the fewest. So
 * `disabled` means that no task with the title is switched on. The time of day, the model and the effort are the
 * owner's, so they aren't compared.
 */
export function compareT3Schedules(rows: T3ScheduleRow[], prompts: Record<T3ScheduleTitle, string>): T3ScheduleReading {
  const out: T3ScheduleReading = {};
  for (const title of T3_SCHEDULE_TITLES) {
    const problems = rows
      .filter((r) => r.title === title)
      .map((r) => [
        ...(r.enabled ? [] : ["disabled" as const]),
        ...(r.type === T3_SCHEDULES[title].type ? [] : ["wrong type" as const]),
        ...(normalized(r.prompt) === normalized(prompts[title]) ? [] : ["outdated prompt" as const]),
      ])
      .sort((a, b) => Number(a.includes("disabled")) - Number(b.includes("disabled")) || a.length - b.length);
    const closest: T3ScheduleProblem[] = problems[0] ?? ["missing"];
    if (closest.length) out[title] = closest;
  }
  return out;
}

export type T3ScheduleIO = { readSchedules(t3Home: string): T3ScheduleRow[]; readPrompt(file: string): string };
const realIO: T3ScheduleIO = { readSchedules: readT3Schedules, readPrompt: (file) => readFileSync(join(REPO_ROOT, file), "utf8") };

/**
 * What is wrong with T3's schedules now, against the prompts in the checkout this code runs from, or null when that
 * can't be told (T3's state or a prompt file can't be read). Never throws, and the reason isn't kept: an error about
 * T3's rows might quote them.
 */
export function checkT3Schedules(cfg: Pick<Config, "t3Home">, io: T3ScheduleIO = realIO): T3ScheduleReading | null {
  try {
    const prompts = Object.fromEntries(T3_SCHEDULE_TITLES.map((t) => [t, io.readPrompt(T3_SCHEDULES[t].prompt)])) as Record<T3ScheduleTitle, string>;
    return compareT3Schedules(io.readSchedules(t3HomeOf(cfg)), prompts);
  } catch {
    return null;
  }
}

/**
 * Keep state.t3Schedules in step with a pass's reading: an entry per problem, whose `since` stays while the problem does.
 * Nothing wrong, an unknown reading (null) or the check switched off leaves no record, so no fault either.
 */
export function trackT3Schedules(state: Pick<State, "t3Schedules">, reading: T3ScheduleReading | null, now: number) {
  const at = new Date(now).toISOString();
  const next: T3ScheduleState = {};
  const since = (title: T3ScheduleTitle, p: T3ScheduleProblem) => {
    const prev = state.t3Schedules?.[title]?.[p];
    return typeof prev === "string" && Number.isFinite(Date.parse(prev)) ? prev : at;
  };
  for (const title of T3_SCHEDULE_TITLES) {
    const problems = reading?.[title];
    if (problems?.length) next[title] = Object.fromEntries(problems.map((p) => [p, since(title, p)]));
  }
  if (Object.keys(next).length) state.t3Schedules = next;
  else delete state.t3Schedules;
}
