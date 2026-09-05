// EYE sub-function error result constructors — the single home for the
// machine words "unsupported" and "error" (Architecture.md §5: never fake
// success). Every sub-function that cannot or did not execute returns through
// this file, so the failure vocabulary stays uniform across hosts and both
// error paths share one format:
//   - Center-initiated commands → the manager wraps the returned result into
//     a capability.unsupported / capability.error error frame.
//   - Interception-shaped placeholders → the plugin entry self-calls them and
//     surfaces the reason as a capability.unsupported diagnostic.
// Shared module: byte-synced from _source (plugincheck §2).

import type { ActionResult } from "./contract.js";

/** The host does not implement this capability / interception channel. */
export function capabilityUnsupported(reason: string): ActionResult<never> {
  return { status: "unsupported", reason };
}

/** The capability was attempted and failed; `message` is a bounded summary. */
export function capabilityError(message: string): ActionResult<never> {
  return { status: "error", error: message };
}
