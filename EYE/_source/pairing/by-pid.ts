// EYE pairing strategy: by_pid (EYE/_source/pairing/). RESERVED — not
// implemented. Each strategy lives in its own file (see by-host.ts for the
// active one) so adding a strategy never touches shared pairing code.
//
// A by-process strategy would group EYE connections by bridge process
// (bridgePID) instead of by host. It is intentionally not developed yet; the
// reserved entry point fails loudly rather than silently pairing, so callers
// cannot accidentally depend on behavior that does not exist.

/** Reserved by-process pairing. Not implemented — throws explicitly. */
export function pairByPid(): never {
  throw new Error("pairByPid: not implemented (reserved for by-process pairing)");
}