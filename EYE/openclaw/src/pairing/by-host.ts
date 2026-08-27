// EYE pairing strategy: by_host (EYE/_source/pairing/). One function per
// strategy file so a new strategy is a new file — shared modules stay stable
// (see also by-pid.ts, reserved).
//
// Semantics: every openboss-EYE process on the same host (same hostID from
// ~/.openboss/host-id) belongs to one group. A session is locked by
// (agent, sessionID) and Central assigns it one paired eye within the group
// by its global activity/claim rules — so multiple processes reporting the
// same session collapse to a single stable pair, regardless of PID.
//
// Returns the GroupingMode the identity must report so Central applies
// by-host grouping (protocol GroupingModeByHost).

/** Pairing mode for by-host grouping: all EYE processes of a host share one
 *  hostID; sessions are paired to one eye per (agent, sessionID). */
export function pairByHost(): "by_host" {
  return "by_host";
}