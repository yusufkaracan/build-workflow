import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
import { pipelineFaults, REPO_LOOKUP_FAILING_MINUTES } from "../src/faults";
import { allRepos, discoverRepos, findRepo, LOOKUP_RETRY_MS, type RepoView } from "../src/repos";
import { run, type Result } from "../src/sh";
import type { RepoInfo, State } from "../src/store";

const MIN = 60_000;
const T0 = Date.parse("2026-12-10T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

// A grindDir with two clones: octo/app (default branch master) and octo/lib (main). Only the origin URL matters.
const grind = mkdtempSync(join(tmpdir(), "grind-repos-"));
afterAll(() => rmSync(grind, { recursive: true, force: true }));
for (const name of ["app", "lib"]) {
  const dir = join(grind, name);
  mkdirSync(dir);
  run(["git", "init", "-q", dir]);
  run(["git", "-C", dir, "remote", "add", "origin", `https://github.com/octo/${name}.git`]);
}
const cfg = { owners: ["octo"], contributorRepos: [], grindDir: grind, exclude: [], includeSelf: false } as unknown as Config;

const ok = (slug: string, branch: string, over: Record<string, unknown> = {}): Result => ({
  code: 0, stderr: "",
  stdout: JSON.stringify({ nameWithOwner: slug, isArchived: false, hasIssuesEnabled: true, viewerPermission: "ADMIN", defaultBranchRef: { name: branch }, pushedAt: "2026-12-09T00:00:00Z", ...over }),
});
const BLIP = "HTTP 502: Bad Gateway (https://api.github.com/graphql)";
const fail: Result = { code: 1, stdout: "", stderr: `${BLIP}\n` };
const BRANCH: Record<string, string> = { "octo/app": "master", "octo/lib": "main" };

/** A fake `gh repo view`: answers from `plan` (slug → "ok" | "fail"), counting calls. */
function fakeView(plan: Record<string, "ok" | "fail"> = {}) {
  const calls: string[] = [];
  const view: RepoView = (slug) => {
    calls.push(slug);
    return (plan[slug] ?? "ok") === "ok" ? ok(slug, BRANCH[slug]) : fail;
  };
  return { view, calls, plan };
}
const bySlug = (repos: RepoInfo[], slug: string) => repos.find((r) => r.slug === slug)!;

describe("discoverRepos: a failed gh repo view", () => {
  test("keeps an eligible repo's last good entry, marked; the next successful view clears the mark", () => {
    const good = discoverRepos(cfg, { view: fakeView().view, now: T0 });
    expect(bySlug(good, "octo/app")).toMatchObject({ eligible: true, defaultBranch: "master", pushedAt: "2026-12-09T00:00:00Z" });
    expect(bySlug(good, "octo/app").lookupFailedSince).toBeUndefined();

    const failed = discoverRepos(cfg, { prev: good, view: fakeView({ "octo/app": "fail" }).view, now: T0 + 10 * MIN });
    const app = bySlug(failed, "octo/app");
    expect(app).toMatchObject({ eligible: true, defaultBranch: "master", pushedAt: "2026-12-09T00:00:00Z", lookupFailedSince: iso(T0 + 10 * MIN) });
    expect(app.reason).toBeUndefined();
    expect(app.lookupError).toContain("HTTP 502: Bad Gateway");
    expect(app.lookupError).not.toContain("https://"); // URLs stripped, like other recorded errors
    expect(bySlug(failed, "octo/lib").lookupFailedSince).toBeUndefined(); // the other repo is untouched

    expect(app.viewedAt).toBe(iso(T0)); // the view its fields come from

    const again = discoverRepos(cfg, { prev: failed, view: fakeView().view, now: T0 + 20 * MIN });
    expect(bySlug(again, "octo/app")).toEqual({ ...bySlug(good, "octo/app"), viewedAt: iso(T0 + 20 * MIN) });
  });

  test("keeps the streak's first failure time across failing scans", () => {
    const good = discoverRepos(cfg, { view: fakeView().view, now: T0 });
    let repos = good;
    for (let i = 1; i <= 3; i++) repos = discoverRepos(cfg, { prev: repos, view: fakeView({ "octo/app": "fail" }).view, now: T0 + i * 10 * MIN });
    expect(bySlug(repos, "octo/app")).toMatchObject({ eligible: true, defaultBranch: "master", lookupFailedSince: iso(T0 + 10 * MIN) });
  });

  test("a repo never viewed successfully stays an ineligible placeholder, marked", () => {
    const first = discoverRepos(cfg, { view: fakeView({ "octo/app": "fail" }).view, now: T0 });
    const app = bySlug(first, "octo/app");
    expect(app).toMatchObject({ eligible: false, defaultBranch: "main", lookupFailedSince: iso(T0) });
    expect(app.reason).toStartWith("gh repo view failed: HTTP 502");
    expect(app.viewedAt).toBeUndefined();
    // Failing again keeps the placeholder (it isn't a good entry to keep) and the streak's start.
    const second = discoverRepos(cfg, { prev: first, view: fakeView({ "octo/app": "fail" }).view, now: T0 + 10 * MIN });
    expect(bySlug(second, "octo/app")).toMatchObject({ eligible: false, lookupFailedSince: iso(T0) });
    expect(bySlug(second, "octo/app").reason).toStartWith("gh repo view failed");
  });

  test("a viewed-but-ineligible entry (archived) is kept too; an out-of-scope one (excluded) isn't", () => {
    const archived = discoverRepos(cfg, { view: (s) => ok(s, BRANCH[s], s === "octo/app" ? { isArchived: true } : {}), now: T0 });
    const kept = discoverRepos(cfg, { prev: archived, view: fakeView({ "octo/app": "fail" }).view, now: T0 + MIN });
    expect(bySlug(kept, "octo/app")).toMatchObject({ eligible: false, reason: "archived", defaultBranch: "master", lookupFailedSince: iso(T0 + MIN) });

    // Excluded at the last scan, back in scope now, and its first view fails: nothing good to keep.
    const excluded = discoverRepos({ ...cfg, exclude: ["octo/app"] }, { view: fakeView().view, now: T0 });
    expect(bySlug(excluded, "octo/app").reason).toBe("excluded in config");
    const back = discoverRepos(cfg, { prev: excluded, view: fakeView({ "octo/app": "fail" }).view, now: T0 + MIN });
    expect(bySlug(back, "octo/app")).toMatchObject({ eligible: false, lookupFailedSince: iso(T0 + MIN) });
    expect(bySlug(back, "octo/app").reason).toStartWith("gh repo view failed");
  });
});

describe("allRepos: cache life", () => {
  const state = (): State => ({ repos: {}, plansByDay: {} });

  test("rescans after LOOKUP_RETRY_MS while any entry's lookup is failing, and keeps the 6h life otherwise", () => {
    const s = state();
    const f = fakeView({ "octo/app": "fail" });
    allRepos(cfg, s, false, { view: f.view, now: T0 });
    expect(f.calls.length).toBe(2);
    allRepos(cfg, s, false, { view: f.view, now: T0 + LOOKUP_RETRY_MS - 1 });
    expect(f.calls.length).toBe(2); // still fresh
    f.plan["octo/app"] = "ok";
    const repos = allRepos(cfg, s, false, { view: f.view, now: T0 + LOOKUP_RETRY_MS });
    expect(f.calls.length).toBe(4); // rescanned
    expect(repos.some((r) => r.lookupFailedSince)).toBe(false);
    expect(bySlug(repos, "octo/app")).toMatchObject({ eligible: true, defaultBranch: "master" });
    // Healthy now: the 6h life applies again.
    allRepos(cfg, s, false, { view: f.view, now: T0 + LOOKUP_RETRY_MS + 5 * 3_600_000 });
    expect(f.calls.length).toBe(4);
    allRepos(cfg, s, false, { view: f.view, now: T0 + LOOKUP_RETRY_MS + 6 * 3_600_000 });
    expect(f.calls.length).toBe(6);
  });

  test("passes the previous scan along, so a blip keeps the last good entry in state.repoCache", () => {
    const s = state();
    const f = fakeView();
    allRepos(cfg, s, false, { view: f.view, now: T0 });
    f.plan["octo/app"] = "fail";
    allRepos(cfg, s, true, { view: f.view, now: T0 + MIN });
    expect(s.repoCache!.at).toBe(iso(T0 + MIN));
    expect(bySlug(s.repoCache!.repos, "octo/app")).toMatchObject({ eligible: true, defaultBranch: "master", lookupFailedSince: iso(T0 + MIN) });
  });
});

describe("findRepo", () => {
  const state = (): State => ({ repos: {}, plansByDay: {} });

  test("refreshes when its hit has lookupFailedSince: a master repo that failed once then succeeds is master", () => {
    const s = state();
    const f = fakeView({ "octo/app": "fail" });
    allRepos(cfg, s, false, { view: f.view, now: T0 }); // never viewed: the placeholder says main
    expect(bySlug(s.repoCache!.repos, "octo/app").defaultBranch).toBe("main");
    f.plan["octo/app"] = "ok";
    const r = findRepo(cfg, s, "OCTO/app", { view: f.view, now: T0 + MIN }); // cache still fresh by time
    expect(r).toMatchObject({ slug: "octo/app", eligible: true, defaultBranch: "master" });
    expect(r!.lookupFailedSince).toBeUndefined();
  });

  test("a healthy hit doesn't rescan; a scan the lookup just did isn't repeated", () => {
    const s = state();
    const f = fakeView();
    allRepos(cfg, s, false, { view: f.view, now: T0 });
    findRepo(cfg, s, "octo/app", { view: f.view, now: T0 + MIN });
    expect(f.calls.length).toBe(2);
    // Stale cache: one rescan, even though the view keeps failing.
    f.plan["octo/app"] = "fail";
    const r = findRepo(cfg, s, "octo/app", { view: f.view, now: T0 + 7 * 3_600_000 });
    expect(f.calls.length).toBe(4);
    expect(r).toMatchObject({ eligible: true, defaultBranch: "master", lookupFailedSince: iso(T0 + 7 * 3_600_000) });
  });

  test("a slug that isn't cloned rescans once and finds nothing", () => {
    const s = state();
    const f = fakeView();
    allRepos(cfg, s, false, { view: f.view, now: T0 });
    expect(findRepo(cfg, s, "octo/missing", { view: f.view, now: T0 + MIN })).toBeUndefined();
    expect(f.calls.length).toBe(4);
  });
});

describe("repo-lookup-failing fault", () => {
  const healthy = { now: T0, statusAt: iso(T0 - 5 * MIN), jobs: [] };
  const entry = (slug: string, sinceMin: number, over = {}) => ({
    slug, localPath: `/grind/${slug.split("/")[1]}`, defaultBranch: "master", hasWorkflows: false, pushedAt: "", eligible: true,
    lookupFailedSince: iso(T0 - sinceMin * MIN), lookupError: "HTTP 502: Bad Gateway", ...over,
  });

  test("only after an hour of failures, and gone once the view succeeds", () => {
    expect(pipelineFaults({ ...healthy, repos: [entry("octo/app", REPO_LOOKUP_FAILING_MINUTES - 1)] })).toEqual([]);
    expect(pipelineFaults({ ...healthy, repos: [{ ...entry("octo/app", 0), lookupFailedSince: undefined, lookupError: undefined }] })).toEqual([]);
    expect(pipelineFaults({ ...healthy, repos: [entry("octo/app", 90, { lookupFailedSince: "garbage" })] })).toEqual([]);
    const [f] = pipelineFaults({ ...healthy, repos: [entry("octo/app", REPO_LOOKUP_FAILING_MINUTES)] });
    expect(f).toMatchObject({ kind: "repo-lookup-failing", severity: "warn", since: iso(T0 - 60 * MIN), title: "GitHub lookups of octo/app keep failing" });
    expect(f.detail).toBe("octo/app since 2026-12-10 11:00 UTC (its last good entry is kept): HTTP 502: Bad Gateway; the pump retries every ~10 min");
    expect(f.action).toBe("Run `gh auth status`, then `gh repo view octo/app` to see the error");
  });

  test("names every failing repo, oldest first, and says which get no jobs", () => {
    const placeholder = entry("octo/lib", 120, { eligible: false, defaultBranch: "main", reason: "gh repo view failed: HTTP 502" });
    const [f] = pipelineFaults({ ...healthy, repos: [entry("octo/app", 90), placeholder, entry("octo/new", 10)] });
    expect(f.title).toBe("GitHub lookups of 2 repos keep failing");
    expect(f.since).toBe(iso(T0 - 120 * MIN));
    expect(f.detail).toStartWith("octo/lib since 2026-12-10 10:00 UTC (never looked up successfully, so it gets no jobs): HTTP 502: Bad Gateway; octo/app since");
    expect(f.action).toContain("gh repo view octo/lib");
  });
});
