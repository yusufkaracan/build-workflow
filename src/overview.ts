import { existsSync } from "node:fs";
import { PATHS, searchScopes, type Config } from "./config";
import { localHolds, ownerAttention, queuedFollowUp, type Attention, type UmbrellaInfo } from "./attention";
import { faultsFrom, type PipelineFault } from "./faults";
import { clip, isExcluded, pendingDecisions, toDecisions, type Recorded } from "./decisions";
import { graphql, pickTaskPrFrom, taskBranch, TASK_PR_LIMIT, type GraphqlResult, type IssueRef, type TaskPrInfo } from "./github";
import { freshRepoStates } from "./localsync";
import { readCiBlocked, recentCiBlocked, type CiBlocked } from "./prwait";
import { readWebhook } from "./pump";
import { discoverRepos, selfOutOfScope } from "./repos";
import { ACTIVE, activeWebhookError, listJobs, loadState, readJson, type Job, type RepoInfo, type State, type WebhookError } from "./store";

/**
 * `agentctl overview --json`: the whole pipeline per in-scope repo, for the quota dashboard.
 * Read-only: it never writes state.json, decisions.json, decisions-index.json or job records, and never
 * edits GitHub. All GitHub data comes from one batched GraphQL call, plus one more for the agent PRs of agent:review
 * issues when there are any. "Needs you" is `ownerAttention`,
 * the same function the digest renders, fed from the same label searches.
 */

export const OVERVIEW_VERSION = 1;
const DAY = 86_400_000;
const SEARCHES = { needs: "agent:needs-human", review: "agent:review", stacked: "agent:stacked", decision: "agent:decision" } as const;
type SearchKind = keyof typeof SEARCHES;

const q = (s: string) => JSON.stringify(s);

/** The GraphQL query: one block per in-scope repo (r0, r1, …) plus the digest's label searches per search scope (searchScopes). */
export function overviewQuery(repos: string[], scopes: string[], stackBranch: string, since: string): string {
  const repoBlocks = repos.map((slug, i) => {
    const [owner, name] = slug.split("/");
    return `r${i}: repository(owner: ${q(owner)}, name: ${q(name)}) {
    nameWithOwner url defaultBranchRef { name }
    openPrs: pullRequests(states: OPEN, first: 50, orderBy: {field: CREATED_AT, direction: DESC}) { totalCount nodes { ...Pr } }
    umbrellas: pullRequests(headRefName: ${q(stackBranch)}, first: 5, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number title url state isDraft createdAt mergedAt closedAt mergeable commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }
    stackMerged: pullRequests(baseRefName: ${q(stackBranch)}, states: MERGED, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title url mergedAt headRefName } }
    merged: pullRequests(states: MERGED, first: 30, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title url mergedAt baseRefName headRefName } }
    openIssues: issues(states: OPEN, first: 100, orderBy: {field: CREATED_AT, direction: ASC}) { totalCount nodes { number title url createdAt updatedAt labels(first: 20) { nodes { name } } } }
    closedIssues: issues(states: CLOSED, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}, filterBy: {since: ${q(since)}}) { nodes { number title url closedAt stateReason labels(first: 20) { nodes { name } } } }
  }`;
  });
  // Same queries as searchOpenIssues (the digest's source), so both see the same items.
  const searches = scopes.flatMap((scope, j) =>
    (Object.entries(SEARCHES) as [SearchKind, string][]).map(([kind, label]) =>
      `${kind}${j}: search(type: ISSUE, first: 100, query: ${q(`label:${label} state:open type:issue ${scope.includes("/") ? "repo" : "user"}:${scope}`)}) { issueCount nodes { ...Hit${kind === "decision" ? " ... on Issue { body }" : ""} } }`));
  return `query {
  ${[...repoBlocks, ...searches].join("\n  ")}
}
fragment Pr on PullRequest { number title url baseRefName headRefName isDraft createdAt updatedAt reviewDecision author { login } }
fragment Hit on Issue { number title url createdAt updatedAt repository { nameWithOwner } labels(first: 20) { nodes { name } } }`;
}

// ---------------------------------------------------------------- output types

export type JobView = {
  id: string; mode: string; status: string; issue?: number; title?: string;
  createdAt: string; startedAt?: string; heartbeatAt?: string; finishedAt?: string; stale: boolean; summary?: string;
};
export type IssueState = "working" | "queued" | "blocked" | "decision" | "review" | "stacked" | "other";
export type IssueView = {
  number: number; title: string; url: string; labels: string[]; createdAt: string; updatedAt?: string; state: IssueState;
  queue?: "task" | "implement"; job?: JobView; pr?: { number: number; url: string }; waitingOn?: number[];
};
export type PrView = {
  number: number; title: string; url: string; base: string; head: string; isDraft: boolean; createdAt: string; updatedAt: string;
  author: string | null; reviewDecision: string | null; kind: "umbrella" | "improvement" | "task" | "other"; issue?: number;
};
export type RepoOverview = {
  slug: string; url: string; defaultBranch: string; available: boolean; error?: string;
  paused: boolean; vision: { number: number; title: string; url: string } | null;
  localSync: { status: string; detail: string; at: string } | null;
  /** Why queued work here isn't moving, when something is stopping it. */
  hold: string | null;
  umbrella: { number: number; title: string; url: string; isDraft: boolean; createdAt: string } | null;
  lastUmbrella: { number: number; url: string; state: string; mergedAt: string | null; closedAt: string | null } | null;
  stackedPrs: { number: number; title: string; url: string; mergedAt: string; issue?: number }[];
  openPrs: PrView[]; openPrCount: number;
  issues: Record<IssueState, IssueView[]>; openIssueCount: number; issuesTruncated: boolean;
  resolved: {
    issues: { number: number; title: string; url: string; closedAt: string; reason: string | null; labels: string[] }[];
    prs: { number: number; title: string; url: string; mergedAt: string; base: string; head: string; intoStack: boolean }[];
  };
  jobs: { active: JobView[]; recent: JobView[]; recentCount: number };
  attention: Attention[];
  pendingAnswers: { number: number; question: string; answer: string; at: string }[];
};
export type Overview = {
  version: number; generatedAt: string; owner: string; stackBranch: string; windowDays: number;
  paused: boolean; configured: boolean; reposCachedAt: string | null;
  github: { available: boolean; errors: string[]; truncated: string[] };
  attention: Attention[];
  /** Items the digest lists for repos it can't plan in (e.g. archived, not excluded); not shown here. */
  outOfScope: { attention: number };
  repos: RepoOverview[];
  /** Only while the worker webhook refuses launches (activeWebhookError). Holds a hash of its URL, never the URL. */
  webhookError?: WebhookError;
  /** Faults of the pipeline itself (src/faults.ts), the same the digest lists first under "Needs you". Only when there is one. */
  pipelineFaults?: PipelineFault[];
};

export type OverviewInput = {
  cfg: Config; now: number; windowDays: number;
  repos: RepoInfo[]; reposCachedAt: string | null;
  gh: Record<string, any> | null; ghErrors: { message: string; path?: (string | number)[] }[];
  jobs: Job[]; state: State; pending: Record<string, Recorded[]>;
  paused: boolean; configured: boolean;
  /** pr-wait's recent sightings of GitHub Actions refusing jobs (recentCiBlocked). */
  ciBlocked?: CiBlocked;
  /** The active webhook error, if any (activeWebhookError). */
  webhookError?: WebhookError | null;
  /** pipelineFaults(), not filtered by repo scope: they're about the pipeline, not a repo. */
  pipelineFaults?: PipelineFault[];
  /** The review issues' agent PRs (taskPrsFrom), keyed `<repo lowercased>#<issue>`. Missing ones get the plain review item. */
  taskPrs?: Record<string, TaskPrInfo>;
};

// ---------------------------------------------------------------- building it

const labelsOf = (n: any): string[] => (n?.labels?.nodes ?? []).map((l: any) => l?.name).filter(Boolean);
const toRef = (n: any): IssueRef => ({
  repo: n.repository?.nameWithOwner ?? "", number: n.number, title: n.title ?? "", labels: labelsOf(n),
  createdAt: n.createdAt ?? "", updatedAt: n.updatedAt, url: n.url ?? "", ...(typeof n.body === "string" ? { body: n.body } : {}),
});
const lc = (s: string) => s.toLowerCase();
const issueFromHead = (head: string, prefix: string) => {
  const m = head.match(new RegExp(`^${prefix}(\\d+)$`));
  return m ? Number(m[1]) : undefined;
};

/** An umbrella PR node from the query, as ownerAttention reads it. */
export const umbrellaInfo = (p: any): UmbrellaInfo => ({
  number: p.number, url: p.url, createdAt: p.createdAt, mergeable: p.mergeable,
  checks: p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
});

/**
 * The agent:review issues whose agent PR the overview looks up (taskPrQuery): the review hits in the overview's repos
 * (`inScope`), minus excluded repos and queued follow-ups, so nothing is read for a repo the overview doesn't show.
 */
export function reviewTargets(cfg: Config, gh: Record<string, any> | null, inScope: string[]): { repo: string; issue: number }[] {
  const scope = new Set(inScope.map(lc));
  const seen = new Map<string, { repo: string; issue: number }>();
  searchScopes(cfg).forEach((_, j) => {
    for (const n of gh?.[`review${j}`]?.nodes ?? []) {
      const repo = n?.repository?.nameWithOwner;
      if (!repo || typeof n.number !== "number" || queuedFollowUp(labelsOf(n))) continue;
      if (!scope.has(lc(repo)) || isExcluded(cfg, repo)) continue;
      seen.set(`${lc(repo)}#${n.number}`, { repo, issue: n.number });
    }
  });
  return [...seen.values()];
}

/**
 * The second GraphQL call (#115): every PR from each review issue's task branch, by exact head name (t0, t1, …), so
 * the newest one is found however many other PRs the repo has. Only made when there are review issues.
 */
export function taskPrQuery(targets: { repo: string; issue: number }[]): string {
  const blocks = targets.map(({ repo, issue }, i) => {
    const [owner, name] = repo.split("/");
    return `t${i}: repository(owner: ${q(owner)}, name: ${q(name)}) { pullRequests(headRefName: ${q(taskBranch(issue))}, first: ${TASK_PR_LIMIT}, orderBy: {field: CREATED_AT, direction: DESC}) { totalCount nodes { number url state isCrossRepository } } }`;
  });
  return `query {\n  ${blocks.join("\n  ")}\n}`;
}

/**
 * taskPrQuery's answer as `<repo lowercased>#<issue>` → the PR to report (pickTaskPrFrom). A target GitHub didn't
 * answer for, or reported an error on, is left out, so it gets the plain item.
 */
export function taskPrsFrom(targets: { repo: string; issue: number }[], data: Record<string, any> | null, errors: GraphqlResult["errors"] = []): Record<string, TaskPrInfo> {
  const out: Record<string, TaskPrInfo> = {};
  const failed = new Set(errors.map((e) => e.path?.[0]));
  targets.forEach(({ repo, issue }, i) => {
    const prs = data?.[`t${i}`]?.pullRequests;
    const nodes = prs?.nodes;
    const pr = Array.isArray(nodes) && !failed.has(`t${i}`) ? pickTaskPrFrom(nodes, prs.totalCount ?? nodes.length) : undefined;
    if (pr) out[`${lc(repo)}#${issue}`] = pr;
  });
  return out;
}

export function jobView(j: Job, cfg: Config, now: number): JobView {
  const beat = Date.parse(j.heartbeatAt ?? j.startedAt ?? j.createdAt);
  const ref = j.status === "launched" ? Date.parse(j.createdAt) : Math.max(beat, j.councilUntil ? Date.parse(j.councilUntil) : 0);
  const limit = (j.status === "launched" ? cfg.launchTimeoutMinutes : cfg.staleMinutes) * 60_000;
  return {
    id: j.id, mode: j.mode, status: j.status, issue: j.issue, title: j.title,
    createdAt: j.createdAt, startedAt: j.startedAt, heartbeatAt: j.heartbeatAt, finishedAt: j.finishedAt,
    stale: ACTIVE.includes(j.status) && Number.isFinite(ref) && now - ref > limit,
    ...(j.summary ? { summary: clip(j.summary, 300) } : {}),
  };
}

/** Where an open issue sits in the pipeline, from its labels. */
export function issueState(labels: string[]): IssueState {
  const has = (l: string) => labels.includes(l);
  if (has("agent:decision")) return "decision";
  if (has("agent:needs-human")) return "blocked";
  if (has("agent:working")) return "working";
  if (queuedFollowUp(labels)) return "queued";
  if (has("agent:review")) return "review";
  if (has("agent:stacked")) return "stacked";
  if (has("agent:ready") || has("agent:improvement")) return "queued";
  return "other";
}

export function buildOverview(inp: OverviewInput): Overview {
  const { cfg, now, gh } = inp;
  const since = now - inp.windowDays * DAY;
  const inScope = new Set(inp.repos.map((r) => lc(r.slug)));
  const truncated: string[] = [];

  // "Needs you": the digest's inputs and the digest's function.
  const hits = (kind: SearchKind): IssueRef[] => searchScopes(cfg).flatMap((_, j) => {
    const s = gh?.[`${kind}${j}`];
    if (s && s.issueCount > (s.nodes?.length ?? 0)) truncated.push(`${SEARCHES[kind]} search (${s.issueCount} results, first ${s.nodes.length} used)`);
    return (s?.nodes ?? []).filter((n: any) => n?.number).map(toRef);
  });
  const searchesOk = !!gh && searchScopes(cfg).every((_, j) => (Object.keys(SEARCHES) as SearchKind[]).every((k) => gh[`${k}${j}`]));
  const blockOf = (slug: string) => {
    const i = inp.repos.findIndex((r) => lc(r.slug) === lc(slug));
    return i >= 0 ? gh?.[`r${i}`] ?? null : null;
  };
  const decisions = toDecisions(cfg, hits("decision"));
  const all = searchesOk
    ? ownerAttention({
      needs: hits("needs"), review: hits("review"), stacked: hits("stacked"), decisions, repoStates: inp.state.repos, ciBlocked: inp.ciBlocked,
      umbrellaFor: (repo) => {
        const open = (blockOf(repo)?.umbrellas?.nodes ?? []).find((p: any) => p.state === "OPEN");
        return open ? umbrellaInfo(open) : undefined;
      },
      taskPrFor: (repo, n) => inp.taskPrs?.[`${lc(repo)}#${n}`],
      excluded: (repo) => isExcluded(cfg, repo), stackCap: cfg.maxStackedPerRepo, now,
    })
    // Without GitHub only the local part of the digest's list is known.
    : localHolds(inp.state.repos, inp.ciBlocked, (repo) => isExcluded(cfg, repo));
  const attention = all.filter((a) => inScope.has(lc(a.repo)));
  const blockedBy = new Map(attention.filter((a) => a.kind === "needs-human" && a.waitingOn).map((a) => [`${lc(a.repo)}#${a.number}`, a.waitingOn!]));

  const errorFor = (i: number) => inp.ghErrors.find((e) => e.path?.[0] === `r${i}`)?.message;
  const repos = inp.repos.map((r, i): RepoOverview => {
    const node = gh?.[`r${i}`] ?? null;
    const slug = r.slug;
    const rs = inp.state.repos[slug];
    const jobs = inp.jobs.filter((j) => lc(j.repo) === lc(slug));
    const active = jobs.filter((j) => ACTIVE.includes(j.status)).map((j) => jobView(j, cfg, now));
    const recentAll = jobs.filter((j) => j.finishedAt && Date.parse(j.finishedAt) >= since).sort((a, b) => b.finishedAt!.localeCompare(a.finishedAt!));
    const pendingAnswers = (inp.pending[slug] ?? []).map((d) => ({ number: d.number, question: clip(d.question, 200), answer: clip(d.answer, 300), at: d.at }));
    const base = {
      slug, url: `https://github.com/${slug}`, defaultBranch: r.defaultBranch, localSync: rs?.localSync ?? null,
      jobs: { active, recent: recentAll.slice(0, 8).map((j) => jobView(j, cfg, now)), recentCount: recentAll.length },
      attention: attention.filter((a) => lc(a.repo) === lc(slug)), pendingAnswers,
    };
    const localHold = rs?.localSync && ["diverged", "error"].includes(rs.localSync.status) ? "Agents skip this repo until your local checkout is reconciled with origin" : null;
    if (!node) {
      const empty = { working: [], queued: [], blocked: [], decision: [], review: [], stacked: [], other: [] };
      return {
        ...base, available: false, error: errorFor(i) ?? (gh ? "GitHub returned no data for this repo" : "GitHub unavailable"),
        paused: false, vision: null, hold: localHold, umbrella: null, lastUmbrella: null, stackedPrs: [], openPrs: [], openPrCount: 0,
        issues: empty, openIssueCount: 0, issuesTruncated: false, resolved: { issues: [], prs: [] },
      };
    }

    const umbrellas: any[] = node.umbrellas?.nodes ?? [];
    const openUmbrella = umbrellas.find((p) => p.state === "OPEN") ?? null;
    const lastUmbrella = umbrellas.find((p) => p.state !== "OPEN") ?? null;
    const lastMerged = umbrellas.find((p) => p.state === "MERGED");
    // Stacked = merged into the stack branch since the last umbrella landed (the stack restarts from main then).
    const cut = lastMerged?.mergedAt ? Date.parse(lastMerged.mergedAt) : 0;
    const stackedPrs = (node.stackMerged?.nodes ?? [])
      .filter((p: any) => p.mergedAt && Date.parse(p.mergedAt) > cut)
      .sort((a: any, b: any) => a.mergedAt.localeCompare(b.mergedAt))
      .map((p: any) => ({ number: p.number, title: p.title, url: p.url, mergedAt: p.mergedAt, issue: issueFromHead(p.headRefName ?? "", "agent/imp-") }));

    const openPrs: PrView[] = (node.openPrs?.nodes ?? []).map((p: any) => {
      const head = p.headRefName ?? "";
      const kind = head === cfg.stackBranch ? "umbrella" : head.startsWith("agent/imp-") ? "improvement" : head.startsWith("agent/task-") ? "task" : "other";
      const issue = issueFromHead(head, "agent/imp-") ?? issueFromHead(head, "agent/task-");
      return {
        number: p.number, title: p.title, url: p.url, base: p.baseRefName, head, isDraft: !!p.isDraft, createdAt: p.createdAt, updatedAt: p.updatedAt,
        author: p.author?.login ?? null, reviewDecision: p.reviewDecision ?? null, kind, ...(issue ? { issue } : {}),
      };
    });
    openPrs.sort((a, b) => Number(b.kind === "umbrella") - Number(a.kind === "umbrella"));
    const prForIssue = new Map(openPrs.filter((p) => p.issue && p.kind !== "umbrella").map((p) => [p.issue!, { number: p.number, url: p.url }]));
    const jobForIssue = new Map(active.filter((j) => j.issue).map((j) => [j.issue!, j]));

    const openIssues: any[] = node.openIssues?.nodes ?? [];
    const visionNode = openIssues.filter((n) => labelsOf(n).includes("agent:vision")).sort((a, b) => a.number - b.number)[0];
    const issues: Record<IssueState, IssueView[]> = { working: [], queued: [], blocked: [], decision: [], review: [], stacked: [], other: [] };
    for (const n of openIssues) {
      const labels = labelsOf(n);
      if (labels.includes("agent:vision")) continue;
      const state = issueState(labels);
      const job = jobForIssue.get(n.number);
      const pr = prForIssue.get(n.number);
      const waitingOn = blockedBy.get(`${lc(slug)}#${n.number}`);
      issues[state].push({
        number: n.number, title: n.title, url: n.url, labels, createdAt: n.createdAt, updatedAt: n.updatedAt, state,
        ...(state === "queued" ? { queue: labels.includes("agent:ready") ? "task" as const : "implement" as const } : {}),
        ...(job ? { job } : {}), ...(pr ? { pr } : {}), ...(waitingOn ? { waitingOn } : {}),
      });
    }
    // The pump's order: owner-approved tasks first, then filed improvements, oldest first.
    issues.queued.sort((a, b) => Number(a.queue === "implement") - Number(b.queue === "implement") || a.createdAt.localeCompare(b.createdAt));

    const paused = !!visionNode && labelsOf(visionNode).includes("agent:paused");
    const rejected = !openUmbrella && lastUmbrella?.state === "CLOSED" && stackedPrs.length > 0;
    const busy = active[0];
    const hold = localHold
      ?? (paused ? "The improvement agent is paused here (agent:paused on the vision issue)" : null)
      ?? (rejected ? `Umbrella PR #${lastUmbrella.number} was closed without merging, so the improvement agent is paused here` : null)
      ?? (busy && issues.queued.length ? `One job per repo: queued work waits for ${busy.mode} job ${busy.id}` : null);

    const openTotal = node.openIssues?.totalCount ?? openIssues.length;
    if (openTotal > openIssues.length) truncated.push(`${slug} open issues (${openTotal}, first ${openIssues.length} shown)`);
    const recentIssues = (node.closedIssues?.nodes ?? [])
      .filter((n: any) => n.closedAt && Date.parse(n.closedAt) >= since)
      .sort((a: any, b: any) => b.closedAt.localeCompare(a.closedAt))
      .map((n: any) => ({ number: n.number, title: n.title, url: n.url, closedAt: n.closedAt, reason: n.stateReason ?? null, labels: labelsOf(n) }));
    const recentPrs = (node.merged?.nodes ?? [])
      .filter((p: any) => p.mergedAt && Date.parse(p.mergedAt) >= since)
      .sort((a: any, b: any) => b.mergedAt.localeCompare(a.mergedAt))
      .map((p: any) => ({ number: p.number, title: p.title, url: p.url, mergedAt: p.mergedAt, base: p.baseRefName, head: p.headRefName, intoStack: p.baseRefName === cfg.stackBranch }));

    return {
      ...base, available: true, ...(errorFor(i) ? { error: errorFor(i) } : {}),
      url: node.url ?? base.url, defaultBranch: node.defaultBranchRef?.name ?? r.defaultBranch,
      paused, vision: visionNode ? { number: visionNode.number, title: visionNode.title, url: visionNode.url } : null, hold,
      umbrella: openUmbrella ? { number: openUmbrella.number, title: openUmbrella.title, url: openUmbrella.url, isDraft: !!openUmbrella.isDraft, createdAt: openUmbrella.createdAt } : null,
      lastUmbrella: lastUmbrella ? { number: lastUmbrella.number, url: lastUmbrella.url, state: lastUmbrella.state, mergedAt: lastUmbrella.mergedAt ?? null, closedAt: lastUmbrella.closedAt ?? null } : null,
      stackedPrs, openPrs, openPrCount: node.openPrs?.totalCount ?? openPrs.length,
      issues, openIssueCount: openTotal, issuesTruncated: openTotal > openIssues.length,
      resolved: { issues: recentIssues, prs: recentPrs },
    };
  });

  return {
    version: OVERVIEW_VERSION, generatedAt: new Date(now).toISOString(), owner: cfg.owners[0], stackBranch: cfg.stackBranch, windowDays: inp.windowDays,
    paused: inp.paused, configured: inp.configured, reposCachedAt: inp.reposCachedAt,
    github: { available: searchesOk, errors: [...new Set(inp.ghErrors.map((e) => e.message))].slice(0, 10), truncated },
    attention, outOfScope: { attention: all.length - attention.length }, repos,
    ...(inp.webhookError ? { webhookError: inp.webhookError } : {}),
    ...(inp.pipelineFaults?.length ? { pipelineFaults: inp.pipelineFaults } : {}),
  };
}

/** In-scope repos: the pump's cached discovery (refreshed by the pump), never re-saved from here. */
export function scopeRepos(cfg: Config, state: State): { repos: RepoInfo[]; cachedAt: string | null } {
  const cached = state.repoCache;
  const list = cached?.repos ?? discoverRepos(cfg);
  const repos = list
    .filter((r) => r.eligible && !isExcluded(cfg, r.slug) && !selfOutOfScope(cfg, r.slug))
    .sort((a, b) => a.slug.localeCompare(b.slug, undefined, { sensitivity: "base" }));
  return { repos, cachedAt: cached?.at ?? null };
}

export function collectOverview(cfg: Config, windowDays = 7): Overview {
  const now = Date.now();
  const stored = loadState(); // read only: never saved
  const webhook = readWebhook();
  const { repos, cachedAt } = scopeRepos(cfg, stored);
  // A checkout the owner has fixed since the pump last synced it shouldn't still be listed as needing them.
  const state = { ...stored, repos: freshRepoStates(stored.repos, repos, cfg) };
  let gh: Record<string, any> | null = null;
  let ghErrors: OverviewInput["ghErrors"] = [];
  try {
    const r = graphql(overviewQuery(repos.map((x) => x.slug), searchScopes(cfg), cfg.stackBranch, new Date(now - windowDays * DAY).toISOString()));
    gh = r.data;
    ghErrors = r.errors;
  } catch (e) {
    ghErrors = [{ message: (e as Error).message }];
  }
  // The review issues' agent PRs, in one more call. If it fails, those items stay plain.
  let taskPrs: Record<string, TaskPrInfo> = {};
  const targets = reviewTargets(cfg, gh, repos.map((r) => r.slug));
  if (targets.length) {
    try {
      const r = graphql(taskPrQuery(targets));
      taskPrs = taskPrsFrom(targets, r.data, r.errors);
    } catch {}
  }
  const jobs = listJobs();
  return buildOverview({
    cfg, now, windowDays, repos, reposCachedAt: cachedAt, gh, ghErrors, jobs, state, taskPrs,
    pending: Object.fromEntries(Object.entries(pendingDecisions()).filter(([r]) => !isExcluded(cfg, r))),
    paused: existsSync(PATHS.paused), configured: !!webhook, webhookError: activeWebhookError(stored, webhook), ciBlocked: recentCiBlocked(readCiBlocked(), now),
    pipelineFaults: faultsFrom(readJson<Record<string, any>>(PATHS.status, {}), stored, jobs, now, undefined, (repo) => isExcluded(cfg, repo)),
  });
}
