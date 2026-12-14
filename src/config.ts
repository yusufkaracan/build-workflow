import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { run, type Result } from "./sh"; // sh.ts imports PATHS from here: fine, as neither uses the other while loading

export const REPO_ROOT = resolve(import.meta.dir, "..");
export const AGENT_HOME = process.env.AGENT_HOME ?? join(homedir(), ".agent-workflow");

export const PATHS = {
  jobs: join(AGENT_HOME, "jobs"),
  repos: join(AGENT_HOME, "repos"),
  worktrees: join(AGENT_HOME, "worktrees"),
  logs: join(AGENT_HOME, "logs"),
  secrets: join(AGENT_HOME, "secrets"),
  state: join(AGENT_HOME, "state.json"),
  status: join(AGENT_HOME, "status.json"),
  paused: join(AGENT_HOME, "PAUSED"),
  kick: join(AGENT_HOME, "KICK"),
  settings: join(AGENT_HOME, "settings.json"),
  /** This machine's config: the folder that holds the owner's repos, whose repos are in scope, and any config.json value changed here. */
  machineConfig: join(AGENT_HOME, "config.json"),
  tickLock: join(AGENT_HOME, "tick.lock"),
  /** Held for a moment while state.json is re-read, changed and written (src/store.ts updateState). */
  stateLock: join(AGENT_HOME, "state.lock"),
  heavyLock: join(AGENT_HOME, "heavy.lock"),
  /** pr-wait's record of GitHub Actions refusing jobs, per repo (src/prwait.ts). */
  ciBlocked: join(AGENT_HOME, "ci-blocked.json"),
  webhook: join(AGENT_HOME, "secrets", "webhook-url"),
  /** CLIProxyAPI's client API key, for the Codex review (review.proxyUrl). */
  cliproxyKey: join(AGENT_HOME, "secrets", "cliproxyapi-key"),
  playbooks: join(REPO_ROOT, "playbooks"),
};

/**
 * Held for a moment while decisions.json is re-read, changed and written (src/decisions.ts, via updateJson). Resolved on
 * each use, like decisions.json itself, so tests that point AGENT_HOME at a scratch folder get a scratch lock too.
 */
export const decisionsLockPath = () => join(process.env.AGENT_HOME ?? AGENT_HOME, "decisions.lock");

/**
 * Whether this copy of the code lives inside the state folder it would run on. Agents keep their clones and job
 * worktrees there, so such a copy is an agent's (maybe half-edited) build-workflow, and it must never act on the
 * live pipeline's jobs, state or settings. An agent tries its copy on a scratch folder: AGENT_HOME=$(mktemp -d).
 */
export function insideStateFolder(root = REPO_ROOT, home = AGENT_HOME): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const r = real(root);
  const h = real(home);
  return r === h || r.startsWith(h + sep);
}

export type Config = {
  /** Folder that holds the owner's repo checkouts. Set per machine; "" until it is. */
  grindDir: string;
  /** GitHub accounts whose repos are in scope; the first is "the owner". Empty means the account `gh` is logged in as. */
  owners: string[];
  /** `owner/repo` slugs to leave alone. */
  exclude: string[];
  /**
   * `owner/repo` slugs of repos the owner doesn't own but can push to (WRITE or better), put in scope like their own.
   * Their issues are searched repo by repo, so the rest of that account's repos stay out of the queue and the digest.
   */
  contributorRepos: string[];
  /**
   * Put the pipeline's own repo (build-workflow) in scope like any other repo. Off unless this machine's config
   * turns it on; the checkout the pipeline runs from is never worked in either way (src/repos.ts).
   */
  includeSelf?: boolean;
  /**
   * Fast-forward the checkout the pipeline runs from when its default branch moves on origin (after the owner merges),
   * verified and rolled back on failure (src/selfupdate.ts). Off unless this machine's config turns it on.
   */
  selfUpdate?: boolean;
  /** T3 Code's home folder (~/.t3 when unset), whose worktrees `agentctl t3-worktrees` inventories. This machine's config only. */
  t3Home?: string;
  /**
   * The pump's automatic prune of dead T3 worktrees (src/t3prune.ts), every 6 hours. On unless this machine's config
   * sets it to false.
   */
  t3WorktreePrune?: boolean;
  /**
   * Hold launches while this machine's Claude sign-in has ended (src/claudelogin.ts). On unless this machine's config
   * sets it to false, for workers that use another login than the pump's, e.g. a `claude setup-token` token.
   */
  claudeLoginHold?: boolean;
  /**
   * Compare T3's two pipeline schedules with this checkout's t3/ files (src/t3schedules.ts). On unless this machine's
   * config sets it to false, for a prompt that was customized in T3 on purpose.
   */
  t3ScheduleCheck?: boolean;
  maxWorkers: number;
  maxConcurrentPlans: number;
  maxPlansPerDay: number;
  minFreeMemMb: number;
  /** Rough RAM a newly launched worker takes; limits how many one tick starts at once. */
  memPerWorkerMb?: number;
  staleMinutes: number;
  launchTimeoutMinutes: number;
  maxAttempts: number;
  maxStackedPerRepo: number;
  planCooldownHours: number;
  stackBranch: string;
  quota: {
    url: string;
    reservePct: number;
    fiveHourStopPct: number;
    fiveHourTightPct: number;
    /** Points ahead of the weekly pace at which quota counts as tight. */
    aheadOfPacePct: number;
    maxStaleMinutes: number;
  };
  review: {
    codexModel: string;
    codexEffort: string;
    timeoutMinutes: number;
    /**
     * CLIProxyAPI's OpenAI-compatible base URL. When set, and its key is in secrets/cliproxyapi-key, the Codex
     * review sends its model calls there, so it can use every ChatGPT account signed in to the proxy.
     * Unset, or with no key, the review uses the Codex CLI's own login.
     */
    proxyUrl?: string;
  };
  heavyTimeoutMinutes: number;
  prWait: { timeoutMinutes: number; minWaitMinutes: number; settleMinutes: number; maxRounds: number };
};

const expandHome = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

// ---------- this machine's config ----------
// config.json in the repo holds only shared defaults: it names no account, repo or folder. What differs per
// person lives in AGENT_HOME/config.json (written by `agentctl init`, which install.sh runs): `grindDir`,
// `owners`, `exclude`, and any other config.json key to change on this machine.

/**
 * This machine's config file, or {} when there is none. Unlike the settings file, a broken one is an error:
 * running on the defaults would drop its `exclude` list and put those repos back in scope.
 */
export function readMachineConfig(path = PATHS.machineConfig): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path} isn't valid JSON: ${(e as Error).message}`);
  }
  if (!isObject(raw)) throw new Error(`${path} must hold a JSON object`);
  for (const key of ["grindDir", "t3Home"]) if (key in raw && typeof raw[key] !== "string") throw new Error(`${path}: "${key}" must be a folder path`);
  for (const key of ["owners", "exclude", "contributorRepos"]) if (key in raw && !isStrings(raw[key])) throw new Error(`${path}: "${key}" must be a list of strings`);
  if (isStrings(raw.contributorRepos)) {
    const bad = raw.contributorRepos.find((s) => !/^[\w.-]+\/[\w.-]+$/.test(s));
    if (bad !== undefined) throw new Error(`${path}: "contributorRepos" takes owner/repo slugs, not ${JSON.stringify(bad)}`);
  }
  for (const key of ["includeSelf", "selfUpdate", "t3WorktreePrune", "claudeLoginHold", "t3ScheduleCheck"]) if (key in raw && typeof raw[key] !== "boolean") throw new Error(`${path}: "${key}" must be true or false`);
  return raw;
}

/**
 * The config as the files say: config.json, this machine's config on top (one level deep, so `{"quota": {"url": ...}}`
 * changes only the URL), then the owner's settings file (changed with `agentctl set`, e.g. from the quota dashboard).
 * Pass null to leave a file out. Nothing is looked up or checked here: see loadConfig.
 */
export function readConfig(path = join(REPO_ROOT, "config.json"), settingsPath: string | null = PATHS.settings, machinePath: string | null = PATHS.machineConfig): Config {
  const cfg = JSON.parse(readFileSync(path, "utf8")) as Config;
  const values = cfg as Record<string, unknown>;
  for (const [key, value] of Object.entries(machinePath ? readMachineConfig(machinePath) : {})) {
    const current = values[key];
    values[key] = isObject(current) && isObject(value) ? { ...current, ...value } : value;
  }
  cfg.grindDir = expandHome(cfg.grindDir ?? "");
  if (typeof cfg.t3Home === "string") cfg.t3Home = expandHome(cfg.t3Home);
  cfg.owners ??= [];
  cfg.exclude ??= [];
  cfg.contributorRepos ??= [];
  if (settingsPath) for (const [name, value] of Object.entries(readOwnerSettings(settingsPath))) setConfigValue(cfg, name as OwnerSettingName, value);
  return cfg;
}

/**
 * The config agentctl runs with. The repos folder has to be set on this machine; with no `owners` set, the owner
 * is the account `gh` is logged in as.
 */
export function loadConfig(): Config {
  const cfg = readConfig();
  if (!cfg.grindDir) throw new Error(`no repos folder is set: run \`agentctl init <folder that holds your repo checkouts>\` (it writes ${PATHS.machineConfig})`);
  if (!cfg.owners.length) cfg.owners = [ghLogin()];
  return cfg;
}

const sameSlug = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether a repo is in scope by owner: one of `owners` owns it, or it's listed in `contributorRepos`. */
export function ownedOrContributed(cfg: Pick<Config, "owners" | "contributorRepos">, slug: string): boolean {
  const owner = slug.split("/")[0];
  return cfg.owners.some((o) => sameSlug(o, owner)) || (cfg.contributorRepos ?? []).some((r) => sameSlug(r, slug));
}

/**
 * Where the pipeline's label searches look: each owner's account (an owner login), then each contributor repo
 * (an `owner/repo` slug) that no owner already covers. `searchOpenIssues` and the overview's query take either form.
 */
export function searchScopes(cfg: Pick<Config, "owners" | "contributorRepos">): string[] {
  const repos = (cfg.contributorRepos ?? []).filter((r, i, all) =>
    !cfg.owners.some((o) => sameSlug(o, r.split("/")[0])) && all.findIndex((x) => sameSlug(x, r)) === i);
  return [...cfg.owners, ...repos];
}

/** The GitHub account `gh` is logged in as. Agents post through it, so its repos are the ones in scope by default. */
export function ghLogin(): string {
  const ask = (cmd: string[]) => {
    let r: Result;
    try {
      r = run(cmd);
    } catch {
      return ""; // no `gh` on this machine
    }
    // No answer isn't "logged out": the fault would send the owner to `gh auth login`.
    if (r.code === 124) throw new Error(`can't tell whose repos to work on: \`${cmd.join(" ")}\` ${r.stderr.split("\n")[0] || "was killed"}. Try again, or set "owners" in ${PATHS.machineConfig}`);
    return r.code === 0 ? r.stdout.trim() : "";
  };
  // gh's own record of the login first (no network). A token from the environment has no record, so ask GitHub then.
  const login = ask(["gh", "config", "get", "user", "-h", "github.com"]) || ask(["gh", "api", "user", "--jq", ".login"]);
  if (!login) throw new Error(`can't tell whose repos to work on: \`gh\` isn't logged in. Run \`gh auth login\`, or set "owners" in ${PATHS.machineConfig}`);
  return login;
}

const isFolder = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * `agentctl init [folder]`: writes this machine's config. A folder given here becomes its `grindDir`; everything
 * else the file already says is kept. `owners` starts as the account `gh` is logged in as, `exclude` empty.
 */
export function initMachineConfig(folder?: string, path = PATHS.machineConfig, login: () => string = ghLogin): Record<string, unknown> {
  const file = readMachineConfig(path);
  if (folder !== undefined) {
    const dir = folder.trim();
    if (!isFolder(expandHome(dir))) throw new Error(`${JSON.stringify(folder)} is not a folder`);
    file.grindDir = dir.startsWith("~") ? dir : resolve(dir);
  }
  if (!file.grindDir && !readConfig(undefined, null, null).grindDir) throw new Error("say which folder holds your repo checkouts: agentctl init <folder>");
  if (!isStrings(file.owners) || !file.owners.length) file.owners = [login()];
  file.exclude ??= [];
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n");
  renameSync(tmp, path);
  return file;
}

// ---------- owner settings ----------
// A few config.json values the owner can change at runtime without editing a config file. They're stored in
// AGENT_HOME/settings.json and take precedence over both config files; `agentctl set` validates and writes them.

// `quota: true` marks the ones config.json keeps under "quota"; the settings file names every setting flat.
export const OWNER_SETTINGS = {
  maxPlansPerDay: { min: 0, max: 100, describe: "plan launches per UTC day (0 = no new plans)" },
  reservePct: { min: -1000, max: 100, quota: true, describe: "% of the weekly Claude limit kept for the owner (the pump stops at 100 minus this; below 0 it plans for more than the week and stops only at the limit)" },
  maxWorkers: { min: 0, max: 15, describe: "agents running at once when quota is normal (0 = launch nothing)" },
  maxConcurrentPlans: { min: 0, max: 10, describe: "planners running at once, within maxWorkers (0 = no planning at all, including turns that act on answered decisions)" },
  fiveHourTightPct: { min: 0, max: 100, quota: true, describe: "Claude 5-hour use at which only 1 agent runs (0 = always, while there is a 5-hour window)" },
  aheadOfPacePct: { min: 0, max: 100, quota: true, describe: "points ahead of the weekly pace at which only 1 agent runs" },
  fiveHourStopPct: { min: 0, max: 100, quota: true, describe: "Claude 5-hour use at which nothing launches (0 = never launch, while there is a 5-hour window)" },
  maxStaleMinutes: { min: 10, max: 1440, quota: true, describe: "minutes before a quota reading counts as missing (then only 1 agent runs)" },
  minFreeMemMb: { min: 0, max: 8000, describe: "MB of free RAM below which no agent or heavy command starts" },
  memPerWorkerMb: { min: 100, max: 4000, describe: "MB each new agent is expected to take; limits how many one pump run starts" },
} as const;
export type OwnerSettingName = keyof typeof OWNER_SETTINGS;
export type OwnerSettings = Partial<Record<OwnerSettingName, number>>;

const inQuota = (name: OwnerSettingName) => "quota" in OWNER_SETTINGS[name];
/** Where each owner setting lives in Config. */
export function configValue(cfg: Config, name: OwnerSettingName): number {
  return (inQuota(name) ? (cfg.quota as Record<string, unknown>)[name] : (cfg as Record<string, unknown>)[name]) as number;
}
function setConfigValue(cfg: Config, name: OwnerSettingName, value: number) {
  if (inQuota(name)) cfg.quota = { ...cfg.quota, [name]: value };
  else (cfg as Record<string, unknown>)[name] = value;
}

export const isOwnerSetting = (name: string): name is OwnerSettingName => Object.hasOwn(OWNER_SETTINGS, name);

/** Parses a value for `name`; returns an error message instead when it's out of range or not a whole number. */
export function parseOwnerSetting(name: OwnerSettingName, raw: unknown): number | string {
  const { min, max } = OWNER_SETTINGS[name];
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*-?\d+\s*$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : `${name} must be a whole number from ${min} to ${max}`;
}

/** A settings-file entry that doesn't apply: its key (null for the whole file) and "<what> (<why>)", on one line. */
export type IgnoredOwnerSetting = { name: string | null; text: string };

/** Control characters escaped and long text cut, so a diagnostic stays on one line (doctor's output is read line by line). */
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
const oneLine = (s: string, max = 80) => cut(JSON.stringify(s.slice(0, max + 1)).slice(1, -1), max);
/** A short preview of a JSON value that never serializes a whole array or object, so it can't throw or blow up. */
const preview = (v: unknown) =>
  Array.isArray(v) ? "[…]" : v && typeof v === "object" ? "{…}" : typeof v === "string" ? `"${oneLine(v, 40)}"` : String(v);

/** One read of the settings file: the entries that apply, and each one that doesn't, with why. Only reads. */
export function scanOwnerSettings(path = PATHS.settings): { settings: OwnerSettings; ignored: IgnoredOwnerSetting[] } {
  const whole = (why: string) => ({ settings: {}, ignored: [{ name: null, text: `whole file (${why})` }] });
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    // Only a missing file is "no settings": existsSync() is also false when a parent folder can't be searched.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { settings: {}, ignored: [] };
    return whole(`unreadable: ${oneLine((e as Error).message)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return whole("not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return whole("not a JSON object");
  const settings: OwnerSettings = {};
  const ignored: IgnoredOwnerSetting[] = [];
  for (const [name, value] of Object.entries(raw)) {
    const shown = `${oneLine(name, 40)} = ${preview(value)}`;
    if (!isOwnerSetting(name)) ignored.push({ name, text: `${shown} (unknown setting)` });
    else {
      const v = parseOwnerSetting(name, value);
      if (typeof v === "number") settings[name] = v;
      else ignored.push({ name, text: `${shown} (${v})` });
    }
  }
  return { settings, ignored };
}

/** The valid entries of the settings file. A missing, unreadable or invalid file or entry is ignored, so config.json applies. */
export function readOwnerSettings(path = PATHS.settings): OwnerSettings {
  return scanOwnerSettings(path).settings;
}

/**
 * Each settings-file entry readOwnerSettings() drops, and why, as "<name> = <value> (<reason>)", or "whole file (<reason>)"
 * when it drops the whole file. Empty when there is no file or every entry applies. Only reads.
 */
export function ignoredOwnerSettings(path = PATHS.settings): string[] {
  return scanOwnerSettings(path).ignored.map((e) => e.text);
}

/**
 * Sets `name` and rewrites the file with only the valid entries. `dropped` lists each other entry the rewrite removed,
 * from the same read the rewrite was built from; an invalid entry under `name` itself is replaced, not dropped.
 */
export function writeOwnerSetting(name: OwnerSettingName, value: number, path = PATHS.settings): { settings: OwnerSettings; dropped: string[] } {
  const { settings, ignored } = scanOwnerSettings(path);
  const next = { ...settings, [name]: value };
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  renameSync(tmp, path);
  return { settings: next, dropped: ignored.filter((e) => e.name !== name).map((e) => e.text) };
}
