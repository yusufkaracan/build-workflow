import { firstErrorLine, type UpkeepReport } from "./faults";
import { dataOf, failedBlocks, graphql, type GraphqlResult } from "./github";
import { run, runOk } from "./sh";

/**
 * Keeps the vision issue's Roadmap in step with GitHub. Only plan turns rewrite the Roadmap, and they can
 * be days apart, so on every tick the pump marks each work issue the Roadmap links (`#N`) with its live
 * status, and marks an item itself once all the work on its `Work:` list has landed or been stacked.
 *
 * The badges and markers are owned by this code: they're stripped and recomputed on every pass, so a plan
 * turn may copy them, drop them or write stale ones, and the next tick puts them right. An item without a
 * `Work:` list never carries a marker, so a passing mention of a finished issue can't mark an open item done.
 */

export type WorkStatus = "done" | "dropped" | "stacked" | "review" | "needs" | "working" | "queued";

const BADGE: Record<WorkStatus, string> = {
  done: "✅ done",
  dropped: "✖ dropped",
  stacked: "📦 stacked",
  review: "👀 PR ready for review",
  needs: "⏸ needs you",
  working: "🔨 in progress",
  queued: "⏳ queued",
};
const MARK = { done: "✅ Done — ", stacked: "📦 Stacked, merge the umbrella PR to land it — ", partial: "🟡 Partly done — " } as const;

/** Labels that make an issue agent work (as opposed to a decision, the vision issue or the owner's own). */
const WORK_LABELS = ["agent:improvement", "agent:ready"];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BADGE_RE = new RegExp(`(#\\d+) \\((?:${Object.values(BADGE).map(esc).join("|")})\\)`, "g");
const LIST_RE = /^(\s*(?:\d+[.)]|[-*+])\s+)/;
const MARK_RE = new RegExp(`^(\\s*(?:\\d+[.)]|[-*+])\\s+)(?:${Object.values(MARK).map(esc).join("|")})`);
const REF_RE = /(?<![\w/&])#(\d+)(?!\d)/g;
const PARTIAL_RE = /\[partial\]/i;
const WORK_RE = /\bWork:/;

export type IssueFacts = { state: string; stateReason: string | null; labels: string[] };

/** The status of one linked issue, or null when it isn't agent work (a decision, a PR, the vision issue). */
export function workStatus(i: IssueFacts): WorkStatus | null {
  if (!i.labels.some((l) => WORK_LABELS.includes(l))) return null;
  if (i.state === "CLOSED") return i.stateReason === "NOT_PLANNED" || i.stateReason === "DUPLICATE" ? "dropped" : "done";
  if (i.labels.includes("agent:stacked")) return "stacked";
  if (i.labels.includes("agent:review")) return "review";
  if (i.labels.includes("agent:needs-human")) return "needs";
  if (i.labels.includes("agent:working")) return "working";
  return "queued";
}

/** [start, end) line range of the "## Roadmap" section's body, or null if there is none. */
function roadmapRange(lines: string[]): [number, number] | null {
  const at = lines.findIndex((l) => /^##\s+roadmap\s*$/i.test(l.trim()));
  if (at < 0) return null;
  let end = at + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
  return [at + 1, end];
}

const refsIn = (s: string) => [...s.replace(BADGE_RE, "$1").matchAll(REF_RE)].map((m) => Number(m[1]));

/** Every issue number the Roadmap section links. */
export function roadmapRefs(body: string): number[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const r = roadmapRange(lines);
  return r ? [...new Set(refsIn(lines.slice(r[0], r[1]).join("\n")))] : [];
}

/**
 * Recompute the Roadmap's badges and item markers from `statuses` (issue number → status; numbers that
 * aren't agent work are absent).
 *
 * - Badges: every linked issue with a status gets one, on whatever Roadmap line it sits.
 * - Markers: an item is a top-level list line (the Roadmap's smallest list indent) plus everything up to the
 *   next one, sub-bullets, blank lines and later paragraphs included. Its marker comes only from the issues
 *   after `Work:` on its `Work:` lines; `[partial]` counts anywhere from the item's line to its last `Work:`
 *   line. An item without linked work on a `Work:` line gets no marker, and sub-items never get one.
 */
export function annotateRoadmap(body: string, statuses: Map<number, WorkStatus>): string {
  const crlf = body.includes("\r\n");
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const r = roadmapRange(lines);
  if (!r) return body;
  const [start, end] = r;
  const indent = (l: string) => l.match(/^\s*/)![0].length;
  for (let i = start; i < end; i++) lines[i] = lines[i].replace(BADGE_RE, "$1").replace(MARK_RE, "$1");
  const items: number[] = [];
  for (let i = start; i < end; i++) if (LIST_RE.test(lines[i])) items.push(i);
  const top = Math.min(...items.map((i) => indent(lines[i])));
  const tops = items.filter((i) => indent(lines[i]) === top);
  tops.forEach((i, t) => {
    const j = tops[t + 1] ?? end;
    const work = lines.slice(i, j).flatMap((l, k) => (WORK_RE.test(l) ? [i + k] : []));
    const refs = work.flatMap((k) => refsIn(lines[k].slice(lines[k].search(WORK_RE)))).filter((n) => statuses.has(n));
    const live = refs.map((n) => statuses.get(n)!).filter((s) => s !== "dropped");
    const landed = live.filter((s) => s === "done" || s === "stacked");
    const partial = work.length > 0 && PARTIAL_RE.test(lines.slice(i, work[work.length - 1] + 1).join("\n"));
    const mark = !live.length ? ""
      : partial ? (landed.length ? MARK.partial : "")
      : landed.length < live.length ? ""
      : live.every((s) => s === "done") ? MARK.done : MARK.stacked;
    if (mark) lines[i] = lines[i].replace(LIST_RE, `$1${mark}`);
  });
  for (let i = start; i < end; i++) lines[i] = lines[i].replace(REF_RE, (m, n) => (statuses.has(Number(n)) ? `${m} (${BADGE[statuses.get(Number(n))!]})` : m));
  const out = lines.join("\n");
  return crlf ? out.replace(/\n/g, "\r\n") : out;
}

// ---------------------------------------------------------------- GitHub side

const q = (s: string) => JSON.stringify(s);
const repoArgs = (slug: string) => {
  const [owner, name] = slug.split("/");
  return `owner: ${q(owner)}, name: ${q(name)}`;
};

export function visionQuery(slugs: string[]): string {
  const blocks = slugs.map((s, i) => `r${i}: repository(${repoArgs(s)}) { issues(labels: ["agent:vision"], states: OPEN, first: 5) { nodes { number body } } }`);
  return `query {\n  ${blocks.join("\n  ")}\n}`;
}

export function issuesQuery(wanted: { slug: string; numbers: number[] }[]): string {
  const blocks = wanted.map(({ slug, numbers }, i) =>
    `r${i}: repository(${repoArgs(slug)}) { ${numbers.map((n) => `i${n}: issue(number: ${n}) { state stateReason labels(first: 30) { nodes { name } } }`).join(" ")} }`);
  return `query {\n  ${blocks.join("\n  ")}\n}`;
}

export function parseStatuses(node: any): Map<number, WorkStatus> {
  const out = new Map<number, WorkStatus>();
  for (const [k, v] of Object.entries(node ?? {})) {
    const m = k.match(/^i(\d+)$/);
    if (!m || !v) continue; // PR numbers and missing issues come back null
    const i = v as any;
    const s = workStatus({ state: i.state, stateReason: i.stateReason ?? null, labels: (i.labels?.nodes ?? []).map((l: any) => l.name) });
    if (s) out.set(Number(m[1]), s);
  }
  return out;
}

/** What reconciling talks to outside this module: GitHub's GraphQL API, and one vision issue's body. Tests swap these out. */
export type RoadmapIO = {
  graphql: (query: string) => GraphqlResult;
  /** The issue's live body and state, read right before an edit. Throws when it can't be read. */
  readIssue: (slug: string, number: number) => { body: string; state: string };
  editBody: (slug: string, number: number, body: string) => void;
};
const realRoadmapIO: RoadmapIO = {
  graphql: (query) => graphql(query),
  readIssue: (slug, number) => {
    const r = run(["gh", "issue", "view", String(number), "--repo", slug, "--json", "body,state"]);
    if (r.code !== 0) throw new Error(r.stderr.trim().split("\n")[0]);
    return JSON.parse(r.stdout) as { body: string; state: string };
  },
  editBody: (slug, number, body) => void runOk(["gh", "issue", "edit", String(number), "--repo", slug, "--body-file", "-"], { input: body }),
};

/**
 * Bring every repo's vision Roadmap up to date: two GraphQL calls for all repos, then one edit per vision
 * issue that changed. The body is re-read right before the edit, so a plan turn or `agentctl decide` that
 * wrote it meanwhile isn't overwritten with an older copy.
 *
 * Statuses are only ever taken from a read that worked: a read with no data throws (the tick logs it and
 * edits nothing), and a repo whose block came back missing or with an error keeps its Roadmap as it is. An
 * empty status map would otherwise strip every badge and marker until the next good tick.
 *
 * A Roadmap that links no issues needs no status read, but it still gets annotated, so a marker left on an item
 * without a `Work:` list is removed. A fresh body that links issues the status read didn't ask about (a plan
 * turn added them meanwhile) is left for the next tick, which reads their statuses.
 *
 * `report` gets each repo's outcome: its error, or null when its check worked. When the issues read throws, the repos
 * it asked about are reported as failed first; a repo whose Roadmap links nothing then gets no outcome, as it wasn't
 * checked through. Neither does one left for the next tick. A vision read that throws reports nothing: it covered every repo.
 */
export function reconcileRoadmaps(slugs: string[], dryRun = false, io: RoadmapIO = realRoadmapIO, report: UpkeepReport = () => {}): string[] {
  if (!slugs.length) return [];
  const out: string[] = [];
  const vRes = io.graphql(visionQuery(slugs));
  const v = dataOf(vRes, "roadmap vision read");
  const vFailed = failedBlocks(vRes.errors);
  if (vFailed.all) throw new Error(`roadmap vision read failed: ${vFailed.all}`);
  const visions = slugs.flatMap((slug, i) => {
    const nodes = v[`r${i}`]?.issues?.nodes;
    if (vFailed.repos.has(i) || !Array.isArray(nodes)) {
      const error = firstErrorLine(vFailed.repos.get(i) ?? "no data for the repo");
      out.push(`${slug}: roadmap left as is, its vision read failed: ${error}`);
      report(slug, error);
      return [];
    }
    const node = [...nodes].sort((a: any, b: any) => a.number - b.number)[0];
    if (!node) {
      report(slug, null);
      return [];
    }
    const numbers = roadmapRefs(node.body ?? "").filter((n) => n !== node.number);
    return [{ slug, number: node.number as number, body: (node.body ?? "") as string, numbers }];
  });
  const linked = visions.filter((vi) => vi.numbers.length);
  let s: Record<string, any> = {};
  let sFailed: ReturnType<typeof failedBlocks> = { all: null, repos: new Map() };
  if (linked.length) {
    try {
      const sRes = io.graphql(issuesQuery(linked));
      s = dataOf(sRes, "roadmap issues read");
      sFailed = failedBlocks(sRes.errors);
      if (sFailed.all) throw new Error(`roadmap issues read failed: ${sFailed.all}`);
    } catch (e) {
      for (const vi of linked) report(vi.slug, (e as Error).message);
      throw e;
    }
  }
  /** One repo's Roadmap: null when it's in order (or was put in order), undefined when it's left for the next tick, else what failed. */
  const update = (vi: (typeof visions)[number]): string | null | undefined => {
    let statuses = new Map<number, WorkStatus>();
    if (vi.numbers.length) {
      const i = linked.indexOf(vi);
      const node = s[`r${i}`];
      if (!node || sFailed.repos.has(i)) {
        const error = firstErrorLine(sFailed.repos.get(i) ?? "no data for the repo");
        out.push(`${vi.slug}#${vi.number}: roadmap left as is, its issues read failed: ${error}`);
        return error;
      }
      statuses = parseStatuses(node);
    }
    if (annotateRoadmap(vi.body, statuses) === vi.body) return null;
    try {
      if (dryRun) {
        out.push(`${vi.slug}#${vi.number}: roadmap would be updated`);
        return null;
      }
      const fresh = io.readIssue(vi.slug, vi.number);
      if (fresh.state !== "OPEN") return null;
      if (roadmapRefs(fresh.body ?? "").some((n) => n !== vi.number && !vi.numbers.includes(n))) return undefined;
      const next = annotateRoadmap(fresh.body ?? "", statuses);
      if (next === fresh.body) return null;
      io.editBody(vi.slug, vi.number, next);
      out.push(`${vi.slug}#${vi.number}: roadmap statuses updated`);
      return null;
    } catch (e) {
      const error = firstErrorLine((e as Error).message);
      out.push(`${vi.slug}#${vi.number}: roadmap update failed: ${error}`);
      return error;
    }
  };
  for (const vi of visions) {
    const outcome = update(vi);
    if (outcome !== undefined) report(vi.slug, outcome);
  }
  return out;
}
