// A scratch T3 home whose database has T3's `scheduled_tasks` table (its column names and constraints, less the ones
// nothing here needs), with markers in every column the pump must never read.
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/config";

export const SCHEDULES_TABLE = `CREATE TABLE scheduled_tasks (
  task_id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, enabled INTEGER NOT NULL, schedule_json TEXT NOT NULL,
  model_selection_json TEXT NOT NULL, webhook_token TEXT, webhook_secret TEXT, thread_mode TEXT NOT NULL DEFAULT 'new_thread')`;

export type TaskRow = { title: string; prompt: unknown; enabled: unknown; schedule_json: string };

/** The text of t3/digest-prompt.md before #131, which schedules created back then still have. */
export const OLD_DIGEST_PROMPT = `Run \`agentctl digest\` and post its markdown output as your reply, unchanged. Then add one final line: the single most useful thing for the owner to do today, or 'Nothing needs you today.'

When the owner replies in this thread with answers to the digest's decisions (for example \`3: B\`, \`3: B, but only on the PDF\`, or \`resume#7: remove it\`), record each one with \`agentctl decide <ref>\` and pipe the owner's answer for that item to it on stdin, e.g. \`printf '%s' 'B, but only on the PDF' | agentctl decide 3\`. Use the ref exactly as they wrote it, and pass their words verbatim: don't paraphrase, summarize or add to them. If an answer is ambiguous, or you can't tell which decision it belongs to, ask them instead of guessing. Then reply with one line per decision showing what was recorded. Record nothing they didn't explicitly answer.
`;

export const repoPrompt = (file: string) => readFileSync(join(REPO_ROOT, "t3", file), "utf8");

export function t3Fixture(table = SCHEDULES_TABLE) {
  const home = mkdtempSync(join(tmpdir(), "t3-schedules-"));
  mkdirSync(join(home, "userdata"));
  const path = join(home, "userdata", "statev2.sqlite");
  const open = () => new Database(path);
  const setup = open();
  setup.run(table);
  setup.close();
  const task = (title: string, file: string, schedule: unknown) => (over: Partial<TaskRow> = {}): TaskRow => ({ title, prompt: repoPrompt(file), enabled: 1, schedule_json: JSON.stringify(schedule), ...over });
  return {
    home,
    path,
    open,
    job: task("Agent job", "agent-job-prompt.md", { type: "webhook", maxDeliveryAgeMinutes: 30, signature: { secret: "MARKER-signature" } }),
    digest: task("Agent digest", "digest-prompt.md", { type: "fixed_time", timeOfDay: "07:30" }),
    /** Replace every task with these. */
    set(rows: TaskRow[]) {
      const db = open();
      db.run("DELETE FROM scheduled_tasks");
      rows.forEach((r, i) =>
        db.run("INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, model_selection_json, webhook_token, webhook_secret) VALUES (?, ?, ?, ?, ?, 'MARKER-model', 'MARKER-token', 'MARKER-secret')", [`MARKER-id-${i}`, r.title, r.prompt, r.enabled, r.schedule_json] as any),
      );
      db.close();
    },
  };
}
