// Claude Code interception-shaped sub functions with no host channel.
// Placeholder functions (Architecture.md §5: never fake success): nothing in
// the hook path can drive them today, so each returns the stable unsupported
// result. The plugin's own startup strategy calls them once and surfaces the
// returned reasons as a debug.info diagnostic, so an unsupported interception
// is visible in the debug console instead of silently missing (subFunction
// monitoring: session 主动停止 / session 被动停止).

import type { ActionResult } from "./sub-function/contract.js";
import { capabilityUnsupported } from "./sub-function/errors.js";

/** Observe the session going idle (turn finished, waiting for input). */
export function observeSessionIdle(): ActionResult<never> {
  return capabilityUnsupported("claude: no idle signal source");
}

/** Observe the user aborting the running turn. */
export function observeSessionAbort(): ActionResult<never> {
  return capabilityUnsupported("claude: no abort channel");
}
