import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ownedOrContributed, REPO_ROOT, type Config } from "./config";
import { firstErrorLine } from "./faults";
import { run, type Result } from "./sh";
import type { RepoInfo, State } from "./store";

const CACHE_MS = 6 * 3_600_000;
/** The cache life while any repo's `gh repo view` is failing: about one pump tick. */
export const LOOKUP_RETRY_MS = 10 * 60_000;

export function parseSlug(url: string): string | null {
  const m = url.trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * The pipeline's own repo (build-workflow) is out of scope for the improvement loop by default: no planning,
 * tasks, stacking, cloning, or syncing of it. It's known by every GitHub remote of this checkout, so a fork
 * (origin) and the repo it was forked from (upstream) are both out of scope.
 * This machine's config can put it in scope with `"includeSelf": true` (see selfOutOfScope); the checkout the
 * pipeline runs from stays out of scope even then.
 */
let selfSlugsCache: string[] | undefined;
export function selfSlugs(): string[] {
  if (selfSlugsCache === undefined) {
    const urls = run(["git", "-C", REPO_ROOT, "config", "--get-regexp", "^remote\\..*\\.url$"]).stdout;
    const slugs = urls.split("\n").map((line) => parseSlug(line.split(/\s+/)[1] ?? "")).filter((s): s is string => !!s);
    selfSlugsCache = [...new Set(slugs.map((s) => s.toLowerCase()))];
  }
  return selfSlugsCache;
}

const realpath = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The checkout this pipeline runs from. Its working tree is live, so no agent or sync ever touches it, whatever the config says. */
export function isLiveCheckout(path: string): boolean {
  return path.startsWith("/") && realpath(path) === realpath(REPO_ROOT);
}

export function isSelfRepo(slugOrPath: string): boolean {
  return selfSlugs().includes(slugOrPath.toLowerCase()) || isLiveCheckout(slugOrPath);
}

/** The part of the config that decides whether the pipeline's own repo is in scope. */
export type SelfScope = Pick<Config, "includeSelf">;

/**
 * Whether a repo (slug) or checkout (path) is kept out of scope for being the pipeline's own: always for the
 * live checkout, and for the repo itself unless this machine's config sets `"includeSelf": true`. Agents then
 * work on the repo like any other, in their own clones and in a separate checkout of it in grindDir.
 */
export function selfOutOfScope(cfg: SelfScope, slugOrPath: string): boolean {
  return isLiveCheckout(slugOrPath) || (!cfg.includeSelf && isSelfRepo(slugOrPath));
}

export function assertNotSelf(cfg: SelfScope, slugOrPath: string) {
  if (!selfOutOfScope(cfg, slugOrPath)) return;
  throw new Error(
    isLiveCheckout(slugOrPath)
      ? `refusing: ${slugOrPath} is the checkout the agent pipeline runs from, which is always out of scope`
      : `refusing: ${slugOrPath} is the agent pipeline's own repo, which is out of scope (set "includeSelf": true in this machine's config to change that)`,
  );
}

/** What `gh repo view` returns; injectable so tests can make it fail. */
export type RepoView = (slug: string) => Result;
const ghRepoView: RepoView = (slug) =>
  run(["gh", "repo", "view", slug, "--json", "nameWithOwner,isArchived,hasIssuesEnabled,viewerPermission,defaultBranchRef,pushedAt"]);

export type DiscoverOpts = {
  /** The previous scan's entries (state.repoCache.repos): a failed view keeps a repo's last good entry from them. */
  prev?: RepoInfo[];
  view?: RepoView;
  now?: number;
};

/** The reasons an entry gets from a successful `gh repo view` (the rest come before the view, or from a failed one). */
const VIEWED_REASON = /^(?:archived|issues are disabled|permission .*)$/;
/** Whether an entry came from a successful `gh repo view`: only those are worth keeping when a later view fails. */
const viewedOk = (r: RepoInfo) => r.eligible || VIEWED_REASON.test(r.reason ?? "");

/**
 * Repos cloned in grindDir whose origin the owner controls, checked against GitHub. When `gh repo view` fails for one
 * (a network blip, a GitHub 5xx, a rate limit), the repo keeps its last good entry from `opts.prev`, marked with
 * `lookupFailedSince` (kept from the streak's first failure) and `lookupError`; never viewed successfully, it gets an
 * ineligible placeholder with the same marks. A successful view drops them.
 */
export function discoverRepos(cfg: Config, opts: DiscoverOpts = {}): RepoInfo[] {
  const view = opts.view ?? ghRepoView;
  const nowIso = new Date(opts.now ?? Date.now()).toISOString();
  const out: RepoInfo[] = [];
  for (const name of readdirSync(cfg.grindDir).sort()) {
    const localPath = join(cfg.grindDir, name);
    if (!existsSync(join(localPath, ".git"))) continue;
    const url = run(["git", "-C", localPath, "remote", "get-url", "origin"]).stdout;
    const slug = parseSlug(url);
    const base = { localPath, defaultBranch: "main", hasWorkflows: false, pushedAt: "" };
    if (!slug) {
      out.push({ ...base, slug: `local/${name}`, eligible: false, reason: "no GitHub origin" });
      continue;
    }
    if (isLiveCheckout(localPath)) {
      out.push({ ...base, slug, eligible: false, reason: "the checkout the pipeline runs from (always out of scope)" });
      continue;
    }
    if (selfOutOfScope(cfg, slug)) {
      out.push({ ...base, slug, eligible: false, reason: "the pipeline's own repo (out of scope unless includeSelf is set)" });
      continue;
    }
    if (!ownedOrContributed(cfg, slug)) {
      out.push({ ...base, slug, eligible: false, reason: `owned by ${slug.split("/")[0]}, not you (add it to contributorRepos to work on it)` });
      continue;
    }
    if (cfg.exclude.some((x) => x.toLowerCase() === slug.toLowerCase())) {
      out.push({ ...base, slug, eligible: false, reason: "excluded in config" });
      continue;
    }
    const r = view(slug);
    if (r.code !== 0) {
      const same = (p: RepoInfo) => p.slug.toLowerCase() === slug.toLowerCase();
      const prevs = (opts.prev ?? []).filter(same);
      const prev = prevs.find((p) => p.localPath === localPath) ?? prevs[0];
      const lookup = { lookupFailedSince: prev?.lookupFailedSince ?? nowIso, lookupError: firstErrorLine(r.stderr) || `exit ${r.code}` };
      if (prev && viewedOk(prev)) {
        out.push({ ...prev, localPath, hasWorkflows: existsSync(join(localPath, ".github", "workflows")), ...lookup });
      } else {
        out.push({ ...base, slug, eligible: false, reason: `gh repo view failed: ${r.stderr.trim().slice(0, 80)}`, ...lookup });
      }
      continue;
    }
    const j = JSON.parse(r.stdout);
    const info: RepoInfo = {
      slug: j.nameWithOwner,
      localPath,
      defaultBranch: j.defaultBranchRef?.name ?? "main",
      hasWorkflows: existsSync(join(localPath, ".github", "workflows")),
      pushedAt: j.pushedAt ?? "",
      eligible: true,
    };
    if (j.isArchived) Object.assign(info, { eligible: false, reason: "archived" });
    else if (!j.hasIssuesEnabled) Object.assign(info, { eligible: false, reason: "issues are disabled" });
    else if (!["ADMIN", "MAINTAIN", "WRITE"].includes(j.viewerPermission)) Object.assign(info, { eligible: false, reason: `permission ${j.viewerPermission}` });
    out.push(info);
  }
  return out;
}

/**
 * The repos, from state.repoCache while it's fresh: CACHE_MS normally, but only LOOKUP_RETRY_MS while any entry's
 * `gh repo view` is failing, so a blip is retried within about a tick instead of hours later.
 */
export function allRepos(cfg: Config, state: State, refresh = false, io: Omit<DiscoverOpts, "prev"> = {}): RepoInfo[] {
  const c = state.repoCache;
  const now = io.now ?? Date.now();
  const life = c?.repos.some((r) => r.lookupFailedSince) ? LOOKUP_RETRY_MS : CACHE_MS;
  if (!refresh && c && now - Date.parse(c.at) < life) return c.repos;
  // Stamped when the scan starts: of two overlapping scans, the one that started later saw each repo later, and
  // applyChanges keeps the repoCache with the later `at`.
  const at = new Date(now).toISOString();
  const repos = discoverRepos(cfg, { ...io, prev: c?.repos, now });
  state.repoCache = { at, repos };
  return repos;
}

/**
 * A repo by slug, rescanning when it's missing from the cache or its cached entry is from a failed `gh repo view`
 * (whose `defaultBranch` may be a placeholder), unless the lookup itself just rescanned.
 */
export function findRepo(cfg: Config, state: State, slug: string, io: Omit<DiscoverOpts, "prev"> = {}): RepoInfo | undefined {
  const hit = (list: RepoInfo[]) => list.find((r) => r.slug.toLowerCase() === slug.toLowerCase());
  const before = state.repoCache;
  const found = hit(allRepos(cfg, state, false, io));
  if ((found && !found.lookupFailedSince) || state.repoCache !== before) return found;
  return hit(allRepos(cfg, state, true, io));
}
