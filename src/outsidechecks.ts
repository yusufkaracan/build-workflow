// The labels of doctor's checks a self-update can't have caused, shared by src/doctor.ts (which prints them) and
// src/selfupdate.ts (which reads them back from doctor's output), so the two can't drift. A module of its own: doctor.ts
// loads pump.ts, which loads selfupdate.ts, so selfupdate.ts can't import doctor.ts.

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
