import { proxyRoute } from "./cliproxy";
import type { Config } from "./config";
import { redactSecrets } from "./faults";
import { clean } from "./sh";

export type QuotaState = "ample" | "normal" | "tight" | "exhausted" | "unknown";

export type QuotaView = {
  state: QuotaState;
  maxWorkers: number; // cap from quota alone; the pump also applies config.maxWorkers
  teamAllowed: boolean;
  codexReview: boolean;
  /** Why the council's Gemini member should be left out, or undefined when it may run. */
  geminiSkip?: string;
  detail: string;
  week?: { used: number; resetsAt: number; windowSec: number; budget: number };
};

export type Projection = {
  projectedPct: number; // Claude weekly usage expected at the reset at the current burn rate
  ratePerHour: number;
  basis: string;
  planAllowed: boolean; // false when the week is on track to run out early: no new improvement ideas
};

type Window = { id: string; usedPct: number | null; resetsAt: number; windowSec: number | null };
/** `error`: why the dashboard's last fetch for the account failed, e.g. "Login token expired. Run `claude` once and it will refresh."
 *  It then serves the last good reading (stale), so `fetchedAt` is that reading's. */
type Account = { provider: string; windows: Window[]; limitReached?: boolean; fetchedAt?: number; error?: unknown };

/** How much of the dashboard's error on the Claude account an unknown reading's detail keeps. */
export const CLAUDE_ERROR_MAX = 160;

const HOUR = 3_600_000;

/**
 * Whether the council's Gemini member (Antigravity in T3 Code) has quota left. Antigravity gives no clean
 * error when its Gemini quota is used up: it claims to be signed out and waits on a browser sign-in until T3
 * times it out after 5 minutes and tries again, so the member never answers. Leave it out instead when
 * there is no reading or any Gemini window is nearly full, with the same lines as the Codex check.
 * Gemini 4 Argon has a bucket of its own (gemini-argon-*); the member runs Gemini 4 Neon, which draws on
 * the plain Gemini buckets.
 */
export function geminiSkipReason(accounts: Account[]): string | undefined {
  const ag = accounts.find((a) => a.provider === "antigravity");
  const windows = (Array.isArray(ag?.windows) ? ag.windows : []).filter(
    (w) => typeof w?.id === "string" && w.id.startsWith("gemini-") && !w.id.startsWith("gemini-argon-") && typeof w.usedPct === "number",
  );
  if (!windows.length) return "no Gemini quota reading";
  const full = windows.find((w) => (w.usedPct as number) >= (w.windowSec === 604800 ? 90 : 85));
  if (!full) return undefined;
  const span = full.windowSec === 604800 ? "weekly" : full.windowSec === 18000 ? "5h" : "quota";
  return `Gemini ${span} ${Math.round(full.usedPct as number)}% used`;
}

/**
 * Turn the ai-quota-dashboard reading into a pacing decision.
 * Claude does the building, so its weekly window, and its 5-hour session window when the account has one,
 * drive the state. Anthropic stopped reporting a 5-hour window for some plans (five_hour: null), so a missing
 * one means "no 5-hour cap", not "no reading". If one comes back, as five_hour or as a model-scoped 5-hour
 * limit, the tightest one counts again.
 * reservePct of the weekly limit is never planned for: it's left for the owner's own work. A negative reserve gives
 * a budget over 100%: the pace and the projection gate are computed against it, so the pump plans and runs as if
 * the week were that big, and only the weekly limit itself (100% used, or limitReached) stops it.
 * The pace line is how much of the remaining budget the elapsed share of the week "allows".
 * codexPool: Codex goes through CLIProxyAPI (src/cliproxy.ts), so any ChatGPT account with room will do.
 */
export function assessQuota(data: any, nowMs: number, cfg: Config, codexPool = false): QuotaView {
  const q = cfg.quota;
  const accounts: Account[] = Array.isArray(data?.accounts) ? data.accounts : [];
  const claude = accounts.find((a) => a.provider === "claude");
  // Every ChatGPT account the dashboard reads. Through CLIProxyAPI, the Codex review and the council's GPT member
  // (T3's Codex instance, assumed to use the same proxy) can run on any of them, since the proxy moves off an account
  // that hits its limit, so Codex is available while any one account has room. Without the proxy, Codex runs on its
  // own login, so only the first account counts, as it did before the proxy.
  const codexAccounts = accounts.filter((a) => a.provider === "openai");
  const codexUsed = (a: Account, id: string) => (Array.isArray(a.windows) ? a.windows : []).find((w) => w.id === id)?.usedPct;
  const codexReview = (codexPool ? codexAccounts : codexAccounts.slice(0, 1)).some(
    (a) => !a.limitReached && (codexUsed(a, "primary") ?? 0) < 85 && (codexUsed(a, "secondary") ?? 0) < 90,
  );
  const geminiSkip = geminiSkipReason(accounts);

  const unknown = (why: string): QuotaView => ({ state: "unknown", maxWorkers: 1, teamAllowed: false, codexReview, geminiSkip, detail: why });
  if (!claude) return unknown("no Claude account in quota data");
  // The dashboard's own reason its Claude fetch failed (an expired login, say), so the quota-unknown fault, doctor,
  // status, the digest and overview say what to do rather than only "stale". It is outside text bound for state and the
  // digest, so anything credential-like is redacted, URLs go, and it's capped.
  const claudeError = typeof claude.error === "string" ? clean(redactSecrets(claude.error), CLAUDE_ERROR_MAX) : "";
  const unknownClaude = (why: string) => unknown(claudeError ? `${why}: ${claudeError}` : why);
  if (claude.fetchedAt && nowMs - claude.fetchedAt > q.maxStaleMinutes * 60_000) return unknownClaude("Claude quota reading is stale");

  const windows = Array.isArray(claude.windows) ? claude.windows : [];
  const week = windows.find((w) => w.id === "seven_day");
  if (!week || typeof week.usedPct !== "number" || !week.resetsAt || !week.windowSec)
    return unknownClaude("Claude weekly quota window missing");
  // Any 5-hour window with a reading: the plan-wide five_hour, or a model-scoped one such as session_fable.
  const fiveUsed = windows
    .filter((w) => (w.id === "five_hour" || w.windowSec === 5 * 3600) && typeof w.usedPct === "number")
    .reduce<number | null>((max, w) => Math.max(max ?? 0, w.usedPct as number), null);
  const fiveText = fiveUsed === null ? "no 5h limit" : `5h ${fiveUsed}%`;
  const weekUsed = week.usedPct;

  const budget = 100 - q.reservePct;
  const weekLeftMs = Math.max(0, week.resetsAt - nowMs);
  const elapsed = Math.min(1, Math.max(0, 1 - weekLeftMs / (week.windowSec * 1000)));
  const pace = budget * elapsed;
  const codexText = codexAccounts.length
    ? `Codex ${codexAccounts.map((a) => `5h ${codexUsed(a, "primary") ?? "?"}% · week ${codexUsed(a, "secondary") ?? "?"}%`).join(" | ")}`
    : "Codex n/a";
  const detail = `Claude ${fiveText} · week ${weekUsed}% (pace ${pace.toFixed(0)}%, budget ${budget}%, resets in ${(weekLeftMs / HOUR).toFixed(0)}h) · ${codexText}`;
  const base = { codexReview, geminiSkip, detail, week: { used: weekUsed, resetsAt: week.resetsAt, windowSec: week.windowSec, budget } };

  // No 5-hour window read means no 5-hour cap, so the 5-hour thresholds don't apply (even when set to 0).
  const fiveStop = fiveUsed !== null && fiveUsed >= q.fiveHourStopPct;
  const fiveTight = fiveUsed !== null && fiveUsed >= q.fiveHourTightPct;
  if (claude.limitReached || fiveStop || weekUsed >= Math.min(budget, 100))
    return { ...base, state: "exhausted", maxWorkers: 0, teamAllowed: false };
  if (fiveTight || weekUsed > pace + (q.aheadOfPacePct ?? 10))
    return { ...base, state: "tight", maxWorkers: 1, teamAllowed: false };
  if (weekUsed < pace - 15 || (weekLeftMs < 24 * HOUR && weekUsed < budget - 15))
    return { ...base, state: "ample", maxWorkers: cfg.maxWorkers, teamAllowed: true };
  return { ...base, state: "normal", maxWorkers: cfg.maxWorkers, teamAllowed: false };
}

/**
 * Project Claude weekly usage at the reset from the average burn rate since the week started: the same rate
 * ai-quota-dashboard's "at this pace" line uses, so the pipeline agrees with what the owner sees. A busy few
 * hours doesn't block planning while the week as a whole is on track. If the projection reaches the budget,
 * the week is "set to run out early" and no new improvement ideas are planned; already-filed issues keep
 * being implemented (the hard stops in assessQuota still apply).
 */
export function projectWeek(view: QuotaView, nowMs: number): Projection {
  // No fresh reading (dashboard down, unreachable, or stale): we can't tell whether the week runs out early,
  // so be conservative. No new improvement ideas; filed issues still run, capped at 1 worker by assessQuota.
  if (!view.week) return { projectedPct: NaN, ratePerHour: NaN, basis: `no fresh quota reading (${view.detail})`, planAllowed: false };
  const { used, resetsAt, windowSec, budget } = view.week;
  const hoursLeft = Math.max(0, (resetsAt - nowMs) / HOUR);
  const rate = used / Math.max(1, windowSec / 3600 - hoursLeft);
  const projectedPct = used + rate * hoursLeft;
  return { projectedPct, ratePerHour: rate, basis: "week average", planAllowed: view.state !== "exhausted" && projectedPct < budget };
}

export function describeProjection(p: Projection, budget?: number): string {
  if (Number.isNaN(p.projectedPct)) return `${p.basis} → no new improvement ideas; filed issues continue`;
  return `on pace for ${p.projectedPct.toFixed(0)}% at reset (${p.ratePerHour.toFixed(2)}%/h, ${p.basis}; budget ${budget ?? "?"}%) → ${p.planAllowed ? "new improvement ideas allowed" : "no new improvement ideas; filed issues continue"}`;
}

export async function fetchQuota(cfg: Config, nowMs = Date.now(), codexPool = proxyRoute(cfg).url !== null): Promise<QuotaView> {
  try {
    const res = await fetch(cfg.quota.url, { headers: { Host: "localhost" }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return assessQuota(await res.json(), nowMs, cfg, codexPool);
  } catch (e) {
    return { state: "unknown", maxWorkers: 1, teamAllowed: false, codexReview: true, geminiSkip: "no Gemini quota reading", detail: `quota dashboard unreachable (${(e as Error).message})` };
  }
}
