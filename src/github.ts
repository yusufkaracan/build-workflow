import { run, runOk, type Result } from "./sh";

export const LABELS: Record<string, { color: string; description: string }> = {
  "agent:ready": { color: "0E8A16", description: "Approved for an agent: it opens a PR to the default branch" },
  "agent:improvement": { color: "1D76DB", description: "Filed by the improvement agent; lands on agent/improvements" },
  "agent:working": { color: "FBCA04", description: "An agent job is working on this right now" },
  "agent:stacked": { color: "5319E7", description: "Merged into agent/improvements; closes when that PR merges" },
  "agent:review": { color: "C2E0C6", description: "An agent PR is open and waiting for your review" },
  "agent:needs-human": { color: "D93F0B", description: "The agent is blocked and needs your input" },
  "agent:decision": { color: "E99695", description: "An agent needs your decision: answer in the digest thread or comment here" },
  "agent:vision": { color: "0052CC", description: "The agent's 'ultimate form' vision and roadmap for this repo" },
  "agent:paused": { color: "000000", description: "Put on the vision issue to pause the improvement agent here" },
};

/** Bump when LABELS changes, so the pump re-creates labels in repos it already set up. */
export const LABELS_VERSION = 2;

export type IssueRef = { repo: string; number: number; title: string; labels: string[]; createdAt: string; updatedAt?: string; url: string; body?: string };

const ISSUE_FIELDS = "repository,number,title,labels,createdAt,updatedAt,url";

/** The `gh search` flag for one search scope (see searchScopes): an account login searches that account, an `owner/repo` slug only that repo. */
const scopeArgs = (scope: string) => [scope.includes("/") ? "--repo" : "--owner", scope];

function toIssueRef(i: any, withBody: boolean): IssueRef {
  return {
    repo: i.repository.nameWithOwner,
    number: i.number,
    title: i.title,
    labels: (i.labels ?? []).map((l: any) => l.name),
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    url: i.url,
    ...(withBody ? { body: i.body ?? "" } : {}),
  };
}

/** The `gh` command for open issues with a label in one search scope (see searchScopes). */
export function issueSearchCommand(scope: string, label: string, withBody = false): string[] {
  return [
    "gh", "search", "issues", ...scopeArgs(scope), "--state", "open", "--label", label,
    "--json", `${ISSUE_FIELDS}${withBody ? ",body" : ""}`, "--limit", "200",
  ];
}

export function searchOpenIssues(scope: string, label: string, withBody = false): IssueRef[] {
  return (JSON.parse(runOk(issueSearchCommand(scope, label, withBody))) as any[]).map((i) => toIssueRef(i, withBody));
}

/** What searchOpenIssues returns at most for one label; a combined search keeps that much room for each. */
const PER_LABEL_LIMIT = 200;
/** GitHub's search returns at most 1000 results, whatever the limit. */
const SEARCH_MAX = 1000;

/** The query term for "any of `labels`" (`label:a,b` is an OR). Throws on labels one search can't hold or a query can't carry unquoted. */
function labelTerm(labels: string[]): string {
  if (!labels.length) throw new Error("label search: no labels");
  if (labels.length * PER_LABEL_LIMIT > SEARCH_MAX) throw new Error(`label search: at most ${SEARCH_MAX / PER_LABEL_LIMIT} labels per search`);
  for (const l of labels) if (!/^[\w:.-]+$/.test(l)) throw new Error(`label search: label ${JSON.stringify(l)} needs quoting in a search query`);
  return `label:${labels.join(",")}`;
}

/**
 * The `gh` command for one search of open issues carrying any of `labels`. The labels go in the query (`label:a,b`
 * is an OR); `--label a,b` would be sent as one quoted label and match nothing. The limit leaves every label the 200
 * a one-label search gets, so combining can't cut a bucket short; `gh` pages 100 at a time and stops when results
 * run out, so a high limit costs nothing when there are few.
 */
export function labelSearchCommand(scope: string, labels: string[], withBody = false): string[] {
  return [
    "gh", "search", "issues", labelTerm(labels), ...scopeArgs(scope), "--state", "open",
    "--json", `${ISSUE_FIELDS}${withBody ? ",body" : ""}`, "--limit", String(labels.length * PER_LABEL_LIMIT),
  ];
}

/**
 * Splits one combined search's results into a bucket per label, in result order. An issue carrying several of the
 * labels goes into each of their buckets, so every bucket equals what a one-label search returns.
 */
export function bucketByLabel(issues: IssueRef[], labels: string[]): Map<string, IssueRef[]> {
  const buckets = new Map(labels.map((l) => [l, [] as IssueRef[]]));
  for (const i of issues) {
    const has = new Set(i.labels.map((l) => l.toLowerCase()));
    for (const l of labels) if (has.has(l.toLowerCase())) buckets.get(l)!.push(i);
  }
  return buckets;
}

/**
 * Open issues in one search scope (an account or an `owner/repo` slug, see searchScopes) carrying each of `labels`, from
 * `gh search issues`: searchOpenIssuesByLabels' fallback for a scope with more results than one GraphQL page. One search
 * covers all the labels, unless it comes back full: it may then have left out some label's issues (the limit is shared,
 * and results come in best-match order, not by label), so each label gets its own search.
 */
export function searchScopeByLabels(scope: string, labels: string[], withBody = false, exec: (cmd: string[]) => string = runOk): Map<string, IssueRef[]> {
  const search = (ls: string[]) => (JSON.parse(exec(labelSearchCommand(scope, ls, withBody))) as any[]).map((i) => toIssueRef(i, withBody));
  const found = search(labels);
  if (labels.length === 1 || found.length < labels.length * PER_LABEL_LIMIT) return bucketByLabel(found, labels);
  return new Map(labels.map((l) => [l, search([l])]));
}

/** GitHub refuses a GraphQL query that could return more nodes than this. */
const GRAPHQL_MAX_NODES = 500_000;

/**
 * The GraphQL query for open issues carrying any of `labels` in every scope (see searchScopes): for scope `i`, the search
 * (`s<i>`) and the account or repo itself (`o<i>`). A search in an account or repo that is gone, renamed or not readable
 * comes back empty without an error, where `gh search` fails, so `o<i>` is what tells that from an empty queue.
 * `followRenames: false` because a search doesn't follow a rename either. An issue holds at most 100 labels.
 * A page is GitHub's most, 100 issues, up to 49 scopes; with more it shrinks, so the query stays within GitHub's node limit.
 */
export function labelScopesQuery(scopes: string[], labels: string[]): string {
  const q = (v: string) => JSON.stringify(v);
  const term = labelTerm(labels);
  // Each issue counts as itself plus its 100 labels.
  const page = Math.max(1, Math.min(100, Math.floor(GRAPHQL_MAX_NODES / (scopes.length * 101))));
  const blocks = scopes.flatMap((scope, i) => {
    const [owner, name] = scope.split("/");
    return [
      `o${i}: ${name === undefined ? `repositoryOwner(login: ${q(owner!)})` : `repository(owner: ${q(owner!)}, name: ${q(name)}, followRenames: false)`} { id }`,
      `s${i}: search(type: ISSUE, first: ${page}, query: ${q(`${term} state:open type:issue ${name === undefined ? "user" : "repo"}:${scope}`)}) { issueCount nodes { ...Hit } }`,
    ];
  });
  return `query {
  ${blocks.join("\n  ")}
}
fragment Hit on Issue { number title url createdAt updatedAt repository { nameWithOwner } labels(first: 100) { nodes { name } } }`;
}

/** What searchOpenIssuesByLabels talks to. Tests swap these out. */
export type LabelSearchIO = { graphql: (query: string) => GraphqlResult; searchScope: (scope: string, labels: string[]) => Map<string, IssueRef[]> };
const realLabelSearchIO: LabelSearchIO = { graphql: (query) => graphql(query), searchScope: (scope, labels) => searchScopeByLabels(scope, labels) };

/**
 * Open issues carrying each of `labels` in all `scopes` (see searchScopes), in scope order, from one GitHub request
 * however many scopes there are: back-to-back searches trip GitHub's secondary rate limit. Only a scope with more results
 * than the page holds is searched again on its own (searchScopeByLabels), so no bucket is cut short.
 *
 * All or nothing: any error GitHub reports, and any scope it didn't answer for, throws. Taking such a scope as "no
 * issues" would look like an empty queue and launch a plan turn over queued work.
 */
export function searchOpenIssuesByLabels(scopes: string[], labels: string[], io: LabelSearchIO = realLabelSearchIO): Map<string, IssueRef[]> {
  const all = new Map(labels.map((l) => [l, [] as IssueRef[]]));
  if (!scopes.length) return all;
  const { data, errors } = io.graphql(labelScopesQuery(scopes, labels));
  if (errors.length) throw new Error(`label search failed: ${errors.map((e) => e.message).join("; ")}`);
  // Every scope is checked before any fallback search runs.
  const pages = scopes.map((scope, i) => {
    const found = data?.[`s${i}`];
    if (!data?.[`o${i}`]) throw new Error(`label search failed: GitHub can't find ${scope}, or this login can't read it`);
    if (typeof found?.issueCount !== "number" || !Array.isArray(found.nodes)) throw new Error(`label search failed: GitHub returned no result for ${scope}`);
    const issues = (found.nodes as any[]).filter((n) => n?.number).map((n) => toIssueRef({ ...n, labels: n.labels?.nodes }, false));
    return { scope, issues, complete: issues.length >= found.issueCount };
  });
  for (const { scope, issues, complete } of pages)
    for (const [l, found] of complete ? bucketByLabel(issues, labels) : io.searchScope(scope, labels)) for (const i of found) all.get(l)!.push(i);
  return all;
}

export function issueView(repo: string, n: number): { state: string; labels: string[]; title: string; url: string } | null {
  const r = run(["gh", "issue", "view", String(n), "--repo", repo, "--json", "state,labels,title,url"]);
  if (r.code !== 0) return null;
  const j = JSON.parse(r.stdout);
  return { state: j.state, labels: j.labels.map((l: any) => l.name), title: j.title, url: j.url };
}

/**
 * Adds and removes labels on an issue in one `gh issue edit`. Throws when the edit fails, with one exception: a
 * remove-only edit whose labels aren't there. gh 2.105 succeeds when the issue doesn't carry a label it is asked to
 * remove, and fails with `'<label>' not found` when the repo has no such label; then the edit is retried without the
 * missing ones (gh changes nothing when any label is unknown), so the rest are still removed. Any other failure (a rate
 * limit, an expired token, a network error) throws, so a caller never takes a label it couldn't remove as gone.
 */
export function editLabels(repo: string, n: number, add: string[], remove: string[] = [], exec: (cmd: string[]) => Result = run) {
  let left = remove;
  for (;;) {
    const args = ["gh", "issue", "edit", String(n), "--repo", repo];
    for (const l of add) args.push("--add-label", l);
    for (const l of left) args.push("--remove-label", l);
    const r = exec(args);
    if (r.code === 0) return;
    const missing = add.length ? [] : left.filter((l) => r.stderr.includes(`'${l}' not found`));
    if (!missing.length) throw new Error(`label edit on ${repo}#${n} failed: ${r.stderr.trim()}`);
    left = left.filter((l) => !missing.includes(l));
    if (!left.length) return;
  }
}
export function comment(repo: string, n: number, body: string) {
  run(["gh", "issue", "comment", String(n), "--repo", repo, "--body-file", "-"], { input: body });
}

/** comment(), but a failed post throws, so a best-effort caller can still log it. */
export function commentChecked(repo: string, n: number, body: string, exec: (cmd: string[], opts: { input: string }) => Result = run) {
  const r = exec(["gh", "issue", "comment", String(n), "--repo", repo, "--body-file", "-"], { input: body });
  if (r.code !== 0) throw new Error(`comment on ${repo}#${n} failed: ${(r.stderr || r.stdout).trim().split("\n")[0] || `gh exited ${r.code}`}`);
}

/**
 * Creates or updates every pipeline label in `repo` (`--force` makes an existing label succeed). Returns null when every
 * label is in place, else the first failure: it stops there, since what failed one call (a rate limit, an expired
 * token) fails the rest too, and the caller retries the whole setup later.
 */
export function ensureLabels(repo: string, exec: (cmd: string[]) => Result = run): string | null {
  for (const [name, { color, description }] of Object.entries(LABELS)) {
    const r = exec(["gh", "label", "create", name, "--repo", repo, "--color", color, "--description", description, "--force"]);
    if (r.code !== 0) return `${name}: ${(r.stderr || r.stdout).trim().split("\n")[0] || `gh exited ${r.code}`}`;
  }
  return null;
}

export type PrInfo = { number: number; url: string; state: string; headRefOid: string; baseRefName: string; headRefName: string; mergedAt?: string | null };

export function prsForHead(repo: string, head: string, state: "open" | "all"): PrInfo[] {
  const out = runOk([
    "gh", "pr", "list", "--repo", repo, "--head", head, "--state", state,
    "--json", "number,url,state,headRefOid,baseRefName,headRefName,mergedAt", "--limit", "10",
  ]);
  return (JSON.parse(out) as PrInfo[]).sort((a, b) => b.number - a.number);
}

/**
 * GitHub's commit check rollup state, from `gh pr … --json statusCheckRollup` (a list of check runs and statuses):
 * FAILURE if any failed, else PENDING if any is still running, else SUCCESS; null with no checks.
 */
export function rollupState(contexts: any[] | null | undefined): string | null {
  if (!contexts?.length) return null;
  let pending = false;
  for (const c of contexts) {
    if (c?.__typename === "StatusContext") {
      if (["FAILURE", "ERROR"].includes(c.state)) return "FAILURE";
      if (["PENDING", "EXPECTED"].includes(c.state)) pending = true;
    } else if (c?.status !== "COMPLETED") pending = true;
    else if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(c.conclusion)) return "FAILURE";
  }
  return pending ? "PENDING" : "SUCCESS";
}

/** The newest open PR from `head` (the umbrella PR), with what ownerAttention needs to tell if it is stuck. */
export function openUmbrella(repo: string, head: string): { number: number; url: string; createdAt: string; mergeable: string; checks: string | null } | undefined {
  const out = runOk([
    "gh", "pr", "list", "--repo", repo, "--head", head, "--state", "open",
    "--json", "number,url,createdAt,mergeable,statusCheckRollup", "--limit", "10",
  ]);
  const pr = (JSON.parse(out) as any[]).sort((a, b) => b.number - a.number)[0];
  return pr ? { number: pr.number, url: pr.url, createdAt: pr.createdAt, mergeable: pr.mergeable, checks: rollupState(pr.statusCheckRollup) } : undefined;
}

/** The newest agent PR for a task issue (head `agent/task-<n>`), as GitHub reports it. */
export type TaskPrInfo = { number: number; url: string; state: "OPEN" | "CLOSED" | "MERGED" };

/** The branch a task job pushes its PR from. */
export const taskBranch = (issue: number) => `agent/task-${issue}`;

/**
 * The PR to report for an issue from the PRs found on its task branch: an open one if there is one (that's the one
 * waiting), else the newest. PRs from a fork (isCrossRepository) aren't the agent's, whatever their branch is called,
 * and nodes without a known state are ignored.
 */
export function pickTaskPr(prs: { number: number; url: string; state: string; isCrossRepository?: boolean }[]): TaskPrInfo | undefined {
  const known = prs.filter((p) => typeof p?.number === "number" && !p.isCrossRepository && ["OPEN", "CLOSED", "MERGED"].includes(p.state)) as TaskPrInfo[];
  const pr = known.sort((a, b) => Number(b.state === "OPEN") - Number(a.state === "OPEN") || b.number - a.number)[0];
  return pr ? { number: pr.number, url: pr.url, state: pr.state } : undefined;
}

/** How long the digest waits for one review issue's PR lookup before showing the plain item. */
export const TASK_PR_TIMEOUT_MS = 20_000;

/** How many PRs one task branch's lookup reads. */
export const TASK_PR_LIMIT = 10;

/**
 * pickTaskPr for a lookup that may have been cut off: when it returned fewer PRs than the branch has (`total`), an
 * open one may be among those not read, so a closed or merged pick is withheld (undefined: the plain item).
 */
export function pickTaskPrFrom(prs: Parameters<typeof pickTaskPr>[0], total: number): TaskPrInfo | undefined {
  const pr = pickTaskPr(prs);
  return pr && pr.state !== "OPEN" && total > prs.length ? undefined : pr;
}

/**
 * The newest agent PR for task issue `issue` (head agent/task-<issue>, any state; pickTaskPr), for the digest's review
 * items. undefined when there is none, when gh fails or takes longer than TASK_PR_TIMEOUT_MS, and when the branch has
 * more PRs than were read and none of them open (pickTaskPrFrom): the caller then shows the plain item.
 */
export function taskPr(repo: string, issue: number, exec: (cmd: string[]) => Result = (cmd) => run(cmd, { timeoutMs: TASK_PR_TIMEOUT_MS })): TaskPrInfo | undefined {
  const r = exec(["gh", "pr", "list", "--repo", repo, "--head", taskBranch(issue), "--state", "all", "--json", "number,url,state,isCrossRepository", "--limit", String(TASK_PR_LIMIT + 1)]);
  if (r.code !== 0) return undefined;
  try {
    const prs = JSON.parse(r.stdout);
    // One more than we read tells us whether there are more than TASK_PR_LIMIT.
    return Array.isArray(prs) ? pickTaskPrFrom(prs.slice(0, TASK_PR_LIMIT), prs.length) : undefined;
  } catch {
    return undefined;
  }
}

export function prView(repo: string, n: number): PrInfo & { mergeable: string } {
  return JSON.parse(
    runOk(["gh", "pr", "view", String(n), "--repo", repo, "--json", "number,url,state,headRefOid,baseRefName,headRefName,mergeable"]),
  );
}

export type GraphqlResult = { data: Record<string, any> | null; errors: { message: string; path?: (string | number)[]; type?: string }[] };

/**
 * One `gh api graphql` call. Partial results come back with their errors; a call without a JSON answer throws. An HTTP
 * error with a JSON body (a secondary rate limit, a bad token) has a `message` and no `errors`: it comes back as one
 * error, worded as gh prints it, which adds the HTTP status.
 */
export function graphql(query: string, timeoutMs = 60_000, exec: (cmd: string[], opts: { input: string; timeoutMs: number }) => Result = run): GraphqlResult {
  const r = exec(["gh", "api", "graphql", "--input", "-"], { input: JSON.stringify({ query }), timeoutMs });
  let body: any = null;
  try {
    body = JSON.parse(r.stdout);
  } catch {}
  if (!body || typeof body !== "object") throw new Error(`gh api graphql failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  const errors = Array.isArray(body.errors) ? body.errors : [];
  if (!body.data && !errors.length) errors.push({ message: r.stderr.trim().split("\n")[0] || body.message || `gh api graphql returned no data (${r.code})` });
  return { data: body.data ?? null, errors };
}

/** The data of a GraphQL read, or a throw naming its first error when there's none (a rate limit, a 5xx with a JSON body). */
export function dataOf(res: GraphqlResult, what: string): Record<string, any> {
  if (res.data) return res.data;
  throw new Error(`${what} returned no data: ${res.errors[0]?.message ?? "no data"}`);
}

/**
 * The repo blocks (`r<i>`) a read's errors make unreliable, each with its first error's message; `all` when an error
 * can't be placed in one block. An issue number that's really a PR comes back null with a NOT_FOUND error on its own
 * node (`["r0", "i74"]`): that's an answer ("not an issue"), not a failed read, so it doesn't count. A NOT_FOUND
 * anywhere else (the repo, or a field below an issue node, such as its labels) does.
 */
export function failedBlocks(errors: GraphqlResult["errors"]): { all: string | null; repos: Map<number, string> } {
  const repos = new Map<number, string>();
  let all: string | null = null;
  for (const e of errors) {
    const m = String(e.path?.[0] ?? "").match(/^r(\d+)$/);
    if (!m) all ??= e.message;
    else if (!(e.type === "NOT_FOUND" && e.path!.length === 2 && /^i\d+$/.test(String(e.path![1]))) && !repos.has(Number(m[1]))) repos.set(Number(m[1]), e.message);
  }
  return { all, repos };
}
