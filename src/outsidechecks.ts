// The labels of doctor's checks a self-update can't have caused, shared by src/doctor.ts (which prints them) and
// src/selfupdate.ts (which reads them back from doctor's output), so the two can't drift; and the predicates both use
// to tell whether one fails right now. A module of its own: doctor.ts loads pump.ts, which loads selfupdate.ts, so
// selfupdate.ts can't import doctor.ts.
import { run } from "./sh";

/**
 * Doctor checks whose ✗ a self-update can't have caused: they read the network, another service or the timer, not
 * the checkout's code. A self-update that fails at doctor only on these is retried (src/selfupdate.ts).
 */
export const OUTSIDE_CHECKS = {
  gh: "gh is authenticated",
  webhook: "webhook accepting launches",
  quota: "quota dashboard reachable",
  timer: "agent-pump.timer active",
} as const;

export type OutsideCheck = (typeof OUTSIDE_CHECKS)[keyof typeof OUTSIDE_CHECKS];
const LABELS: string[] = Object.values(OUTSIDE_CHECKS);

/**
 * The OUTSIDE_CHECKS a failure's reason names (transientReason joins doctor's ✗ labels with ", "), or [] unless
 * every part of it is one: "timed out", "the heavy lock stayed busy" and "out of time for the update" name none.
 */
export function outsideChecksIn(reason: string | undefined): OutsideCheck[] {
  const parts = (reason ?? "").split(", ").map((p) => p.trim()).filter(Boolean);
  return parts.length && parts.every((p) => LABELS.includes(p)) ? (parts as OutsideCheck[]) : [];
}

/** Whether each outside check passes right now, by the same predicate doctor uses for its line. */
export type OutsideProbe = Record<keyof typeof OUTSIDE_CHECKS, () => boolean | Promise<boolean>>;

/** Of `labels`, the ones failing right now. Only those checks are probed. */
export async function failingOutsideChecks(labels: OutsideCheck[], probe: OutsideProbe): Promise<OutsideCheck[]> {
  const failing: OutsideCheck[] = [];
  for (const [key, label] of Object.entries(OUTSIDE_CHECKS) as [keyof typeof OUTSIDE_CHECKS, OutsideCheck][]) {
    if (labels.includes(label) && !(await probe[key]())) failing.push(label);
  }
  return failing;
}

/** Doctor's `gh is authenticated`. */
export const ghAuthed = () => run(["gh", "auth", "status"], { timeoutMs: 30_000 }).code === 0;
/** Doctor's `agent-pump.timer active`. */
export const timerActive = () => run(["systemctl", "--user", "is-active", "agent-pump.timer"], { timeoutMs: 30_000 }).stdout.trim() === "active";
