import { blockedByDecisions, type Decision } from "./decisions";
import type { IssueRef, TaskPrInfo } from "./github";
import { syncProblem } from "./localsync";
import type { CiBlocked } from "./prwait";
import { atStackCap } from "./select";
import type { RepoState } from "./store";

/**
 * What needs the owner. One definition, shared by `agentctl digest` (markdown) and `agentctl overview`
 * (the dashboard), so the two can't drift:
 *  - agent:needs-human issues (noting the open decision that blocks one, if any)
 *  - local checkouts that couldn't be brought in line with origin
 *  - repos where GitHub Actions refused to start jobs (billing), as seen by pr-wait
 *  - open agent:decision questions
 *  - umbrella PRs for repos with stacked improvements (marked `stuck` when the stack won't land or
 *    planning has stopped without the owner), and agent:review issues (saying so when their agent PR was closed or merged)
 * Repos in the config's `exclude` list are left out of all of these.
 */
export type AttentionKind = "needs-human" | "local-checkout" | "ci-blocked" | "decision" | "umbrella" | "review";

export type Attention = {
  kind: AttentionKind;
  repo: string;
  /** Issue number (needs-human, decision, review), umbrella PR number, or the PR where CI was refused (ci-blocked). */
  number?: number;
  url?: string;
  title: string;
  /** The exact thing the owner should do. */
  action: string;
  /** needs-human: open decisions that block it. */
  waitingOn?: number[];
  /** local-checkout: agents skip the repo until it's fixed. */
  blocking?: boolean;
  /** local-checkout: the sync result. ci-blocked: since when, and which checks. umbrella: why it is stuck, only when it is. */
  detail?: string;
  /** decision */
  urgent?: boolean;
  options?: string[];
  recommendation?: string;
  /** umbrella: stacked improvements waiting in it. */
  stacked?: number;
  /** umbrella: why the stack is stuck without the owner (umbrellaStuck). Left out when it isn't. `detail` then says it in words. */
  stuck?: StuckReason[];
  /** umbrella: why the umbrella PR couldn't be looked up, when the lookup failed. One may well be open. */
  lookupError?: string;
  /** review: the issue's agent PR (head agent/task-<n>), when the lookup found one. `detail` says so when it is no longer open. */
  pr?: TaskPrInfo;
};

/** An umbrella PR open this long is stuck: the stack keeps growing behind it. */
export const UMBRELLA_STALE_HOURS = 48;

/**
 * Why a stack won't move without the owner:
 *  - at-cap: the repo has reached the stack cap, so planning for it has stopped (select.ts)
 *  - stale: the umbrella PR has been open UMBRELLA_STALE_HOURS or longer
 *  - conflicting: the umbrella PR has merge conflicts
 *  - failing-checks: the umbrella PR's checks are failing
 */
export type StuckReason = "at-cap" | "stale" | "conflicting" | "failing-checks";

/** The open umbrella PR, as GitHub reports it. The optional fields feed the stuck reasons; missing ones never mark it stuck. */
export type UmbrellaInfo = {
  number: number;
  url: string;
  createdAt?: string;
  /** MERGEABLE, CONFLICTING or UNKNOWN (GitHub still computing). */
  mergeable?: string;
  /** The head commit's check rollup: SUCCESS, FAILURE, ERROR, PENDING, EXPECTED, or none. */
  checks?: string | null;
};

/** An umbrella PR lookup that failed, with its cause in one clean line: unlike undefined, it doesn't mean no PR is open. */
export type UmbrellaLookupFailed = { error: string };

export type AttentionInput = {
  needs: IssueRef[];
  review: IssueRef[];
  stacked: IssueRef[];
  decisions: Decision[]; // already sorted (sortDecisions) and filtered to in-scope repos (openDecisions)
  repoStates: Record<string, RepoState>;
  /** pr-wait's recent sightings of GitHub Actions refusing jobs (recentCiBlocked). */
  ciBlocked?: CiBlocked;
  /** The open umbrella PR for a repo, if any. Only called for repos with stacked improvements. */
  umbrellaFor: (repo: string) => UmbrellaInfo | UmbrellaLookupFailed | undefined;
  /**
   * The newest agent PR for an agent:review issue (pickTaskPr), or undefined when none was found or the lookup failed.
   * Without it, or when it returns undefined, the review item is the plain "review and merge" one.
   */
  taskPrFor?: (repo: string, issue: number) => TaskPrInfo | undefined;
  /** Repos taken out of the pipeline's scope (config `exclude`): nothing of theirs is listed. */
  excluded?: (repo: string) => boolean;
  /** Config `maxStackedPerRepo`: at this many stacked improvements, planning stops (atStackCap). Without it, `at-cap` is never set. */
  stackCap?: number;
  /** For the umbrella's age. Defaults to the current time. */
  now?: number;
};

/** The stuck reasons for a repo's stack, in a fixed order. Empty when it isn't stuck. */
export function umbrellaStuck(stacked: number, pr: UmbrellaInfo | undefined, stackCap: number | undefined, now: number): StuckReason[] {
  const out: StuckReason[] = [];
  if (stackCap !== undefined && atStackCap(stacked, { maxStackedPerRepo: stackCap })) out.push("at-cap");
  if (!pr) return out;
  const opened = pr.createdAt ? Date.parse(pr.createdAt) : NaN;
  if (Number.isFinite(opened) && now - opened >= UMBRELLA_STALE_HOURS * 3_600_000) out.push("stale");
  if (pr.mergeable === "CONFLICTING") out.push("conflicting");
  if (pr.checks === "FAILURE" || pr.checks === "ERROR") out.push("failing-checks");
  return out;
}

const age = (ms: number) => {
  const h = Math.floor(ms / 3_600_000);
  return h >= 48 ? `${Math.floor(h / 24)} days` : `${h}h`;
};

/** What to do about a stack whose umbrella PR couldn't be looked up: opening one could be wrong, since it may be open. */
const findUmbrella = (repo: string) => `Look for the umbrella PR at github.com/${repo}/pulls, then review and merge it`;

/** The words for a stuck stack, and the one thing to do about it. */
function stuckText(repo: string, reasons: StuckReason[], stacked: number, pr: UmbrellaInfo | undefined, lookupFailed: boolean, stackCap: number | undefined, now: number) {
  const why = reasons.map((r) =>
    r === "at-cap" ? `at the stack cap (${stacked}/${stackCap}), so planning for this repo is paused`
      : r === "stale" ? `open ${age(now - Date.parse(pr!.createdAt!))}`
        : r === "conflicting" ? "it has merge conflicts"
          : "its checks are failing");
  if (!pr && lookupFailed) {
    return { detail: [...why, "its umbrella PR couldn't be looked up"].join("; "), action: `${findUmbrella(repo)} to resume planning` };
  }
  if (!pr) {
    return {
      detail: [...why, "no umbrella PR is open"].join("; "),
      action: `Open the umbrella PR (agentctl stack pr ${repo}), then review and merge it to resume planning`,
    };
  }
  const steps: string[] = [];
  if (reasons.includes("conflicting")) steps.push("resolve its merge conflicts on the stack branch (merge the default branch into it)");
  if (reasons.includes("failing-checks")) steps.push("look at its failing checks");
  steps.push(`review and merge umbrella PR #${pr.number} to land them${reasons.includes("at-cap") ? " and resume planning" : ""}`);
  const action = steps.join(", then ");
  return { detail: why.join("; "), action: action[0].toUpperCase() + action.slice(1) };
}

/** An issue carrying both agent:ready and agent:review: a follow-up the owner asked for, waiting for the pump to launch it. */
export const queuedFollowUp = (labels: string[]) => labels.includes("agent:ready") && labels.includes("agent:review");

const refs = (ns: number[]) => ns.map((n) => `#${n}`).join(", ");

export function ownerAttention(inp: AttentionInput): Attention[] {
  const out: Attention[] = [];
  const skip = inp.excluded ?? (() => false);
  const waiting = blockedByDecisions(inp.decisions);
  for (const i of inp.needs) {
    if (skip(i.repo)) continue;
    const on = waiting.get(`${i.repo.toLowerCase()}#${i.number}`);
    out.push({
      kind: "needs-human", repo: i.repo, number: i.number, url: i.url, title: i.title,
      action: on
        ? `Answer decision ${refs(on)}: that unblocks it`
        : "Do what the issue asks or reply there, then remove the agent:needs-human label",
      ...(on ? { waitingOn: on } : {}),
    });
  }
  for (const [slug, r] of Object.entries(inp.repoStates)) {
    if (skip(slug) || !syncProblem(r.localSync)) continue;
    const blocking = r.localSync!.status !== "behind-dirty";
    out.push({
      kind: "local-checkout", repo: slug, title: "Local checkout out of sync with origin", detail: r.localSync!.detail, blocking,
      action: blocking
        ? "Reconcile your local checkout with origin (merge or rebase, then push): agents skip this repo until then"
        : "Commit or stash the local changes so your checkout can fast-forward",
    });
  }
  for (const [slug, e] of Object.entries(inp.ciBlocked ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (skip(slug)) continue;
    const at = (iso?: string) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "an unknown time");
    out.push({
      kind: "ci-blocked", repo: slug, ...(e.pr ? { number: e.pr, url: `https://github.com/${slug}/pull/${e.pr}` } : {}),
      title: "GitHub Actions is refusing to start CI jobs (included minutes or budget used up, or a payment failed)",
      detail: `Since ${at(e.since ?? e.lastSeen)}, last refused ${at(e.lastSeen)}${e.pr ? ` on PR #${e.pr}` : ""}${e.checks?.length ? `: ${e.checks.join(", ")}` : ""}`,
      action: "Add or raise an Actions budget at github.com/settings/billing (Budgets and alerts), or wait for the reset on the 1st. Agents verify locally meanwhile",
    });
  }
  for (const d of inp.decisions) {
    out.push({
      kind: "decision", repo: d.repo, number: d.number, url: d.url, title: d.question, urgent: d.urgent, options: d.options, recommendation: d.recommendation,
      action: `Answer it: comment on the issue, or reply in the 🤖 Agent pipeline thread (agentctl decide ${d.repo.split("/")[1]}#${d.number} "<answer>")`,
    });
  }
  for (const repo of [...new Set(inp.stacked.map((i) => i.repo))].filter((r) => !skip(r)).sort()) {
    const n = inp.stacked.filter((i) => i.repo === repo).length;
    const found = inp.umbrellaFor(repo);
    const lookupError = found && "error" in found ? found.error : undefined;
    const pr = found && "error" in found ? undefined : found;
    const item: Attention = lookupError !== undefined
      ? { kind: "umbrella", repo, title: `${n} stacked improvement(s)`, stacked: n, lookupError, action: `${findUmbrella(repo)} to land them` }
      : pr
        ? { kind: "umbrella", repo, number: pr.number, url: pr.url, title: `${n} stacked improvement(s)`, stacked: n, action: `Review and merge umbrella PR #${pr.number} to land them` }
        : { kind: "umbrella", repo, title: `${n} stacked improvement(s)`, stacked: n, action: "Nothing to merge yet: the umbrella PR isn't open" };
    const now = inp.now ?? Date.now();
    const stuck = umbrellaStuck(n, pr, inp.stackCap, now);
    out.push(stuck.length ? { ...item, stuck, ...stuckText(repo, stuck, n, pr, lookupError !== undefined, inp.stackCap, now) } : item);
  }
  for (const i of inp.review) {
    // agent:ready + agent:review is a follow-up the owner sent back for changes, queued for the pump (#85): not a PR to review.
    if (skip(i.repo) || queuedFollowUp(i.labels)) continue;
    out.push(reviewItem(i, inp.taskPrFor?.(i.repo, i.number)));
  }
  return out;
}

/**
 * An agent:review issue, said truthfully from its agent PR (#115): the label stays on when the owner closes the PR
 * without merging, or merges one that didn't close the issue, and there's then nothing to review. With no PR found
 * (or a failed lookup) it's the plain item, never dropped.
 */
function reviewItem(i: IssueRef, pr: TaskPrInfo | undefined): Attention {
  const item: Attention = { kind: "review", repo: i.repo, number: i.number, url: i.url, title: i.title, action: "Review and merge the agent's PR for this issue" };
  if (!pr) return item;
  if (pr.state === "CLOSED") {
    return {
      ...item, pr, detail: `Its agent PR #${pr.number} was closed without merging`,
      action: "Close the issue if you don't want it, or comment what to change and add agent:ready again for another attempt",
    };
  }
  if (pr.state === "MERGED") return { ...item, pr, detail: `Its agent PR #${pr.number} was merged`, action: "Close the issue (the PR didn't close it)" };
  return { ...item, pr };
}

/**
 * The part of ownerAttention known without GitHub: `local-checkout` and `ci-blocked` holds, in the digest's order.
 * `overview` falls back to it when GitHub is unavailable; `doctor` and `status` show it on its own.
 */
export function localHolds(repoStates: Record<string, RepoState>, ciBlocked: CiBlocked | undefined, excluded?: (repo: string) => boolean): Attention[] {
  return ownerAttention({ needs: [], review: [], stacked: [], decisions: [], repoStates, ciBlocked, umbrellaFor: () => undefined, excluded });
}

/** One line for a hold in `doctor` and `status`: `<repo>: <title> — <action>`. */
export const holdLine = (a: Attention) => `${a.repo}: ${a.title} — ${a.action}`;
