import { holdLine, localHolds, type Attention } from "./attention";
import { faultLine, faultsFrom, type PipelineFault } from "./faults";
import { recentCiBlocked, type CiBlocked } from "./prwait";
import type { Job, State } from "./store";

/**
 * The signals `agentctl doctor` and `agentctl status` show from local files only (no network, no git): the
 * pipeline's faults and the repos on hold. Same definitions as the digest and `overview --json`
 * (faultsFrom, ownerAttention via localHolds), so the surfaces can't drift.
 */
export type LocalInputs = {
  /** status.json, as read. */
  status: () => Record<string, any>;
  state: Pick<State, "quotaUnknownSince" | "stuckWorktrees" | "selfUpdate" | "tickFailure" | "decisionFailures" | "codexReview" | "liveCheckout" | "repoCache" | "claudeLogin" | "upkeepFailures" | "digest" | "t3Schedules"> & { repos?: State["repos"] };
  jobs: () => Job[];
  /** ci-blocked.json, as read: recentCiBlocked picks what still counts. */
  ciBlocked: () => CiBlocked;
  now: number;
  /** Repos out of scope (config `exclude`). */
  excluded?: (repo: string) => boolean;
};

export type LocalSignals = {
  faults: PipelineFault[];
  holds: Attention[];
  /** Set when the faults couldn't be worked out (an unreadable job record, say). */
  faultError?: string;
  /** One per source of holds that couldn't be read; the holds from the other source are still listed. */
  holdErrors: string[];
};

const message = (e: unknown) => (e as Error)?.message ?? String(e);

/**
 * Faults and holds, in the digest's order. The `self-update` fault is left out: both commands already show the
 * self-update on a line of their own. Never throws: each of the three parts (faults, checkout holds, CI holds)
 * fails on its own, so a damaged file hides only what it feeds.
 */
export function localSignals(inp: LocalInputs): LocalSignals {
  const out: LocalSignals = { faults: [], holds: [], holdErrors: [] };
  try {
    out.faults = faultsFrom(inp.status(), inp.state, inp.jobs(), inp.now, undefined, inp.excluded).filter((f) => f.kind !== "self-update");
  } catch (e) {
    out.faultError = `couldn't read the pipeline's state (${message(e)})`;
  }
  // localHolds lists local-checkout items before ci-blocked ones, so the two halves keep the digest's order.
  try {
    out.holds.push(...localHolds(inp.state.repos ?? {}, undefined, inp.excluded));
  } catch (e) {
    out.holdErrors.push(`couldn't read the checkouts' sync state (${message(e)})`);
  }
  try {
    const ci = inp.ciBlocked();
    if (!ci || typeof ci !== "object" || Array.isArray(ci)) throw new Error("not a JSON object");
    out.holds.push(...localHolds({}, recentCiBlocked(ci, inp.now), inp.excluded));
  } catch (e) {
    out.holdErrors.push(`couldn't read ci-blocked.json (${message(e)})`);
  }
  return out;
}

/** `agentctl status`'s `last tick` line, marked stale while the pump-not-ticking fault is raised. */
export function tickLine(status: Record<string, any>, faults: PipelineFault[]): string {
  const stale = typeof status.at === "string" && faults.some((f) => f.kind === "pump-not-ticking");
  return `last tick ${status.at ?? "never"}${stale ? " (STALE: the pump isn't ticking)" : ""}: ${status.decision ?? "-"}`;
}

/** The lines for the faults and the holds (read errors first), as `doctor` and `status` show them. */
export const faultItems = (s: LocalSignals) => [...(s.faultError ? [s.faultError] : []), ...s.faults.map(faultLine)];
export const holdItems = (s: LocalSignals) => [...s.holdErrors, ...s.holds.map(holdLine)];

/** `agentctl status`'s `faults:` and `on hold:` sections; nothing when there are none. */
export function signalLines(s: LocalSignals): string[] {
  const faults = faultItems(s);
  const holds = holdItems(s);
  return [
    ...(faults.length ? ["faults:", ...faults.map((l) => `  ${l}`)] : []),
    ...(holds.length ? ["on hold:", ...holds.map((l) => `  ${l}`)] : []),
  ];
}
