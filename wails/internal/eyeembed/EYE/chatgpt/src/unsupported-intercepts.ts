// ChatGPT interception-shaped sub functions with no host channel. Placeholder
// functions (Architecture.md §5: never fake success): nothing in the hook
// path can drive them today, so each returns the stable unsupported result.
// The plugin's own startup strategy calls all three once and surfaces the
// returned reasons as a debug.info diagnostic, so an unsupported interception
// is visible in the debug console instead of silently missing (subFunction
// monitoring: 用户调用其他工具 / session 主动停止 / session 被动停止).

import type { ActionResult } from "./sub-function/contract.js";
import { capabilityUnsupported } from "./sub-function/errors.js";

/** Intercept non-boss slash commands typed by the user. */
export function observeUserCommand(): ActionResult<never> {
  return capabilityUnsupported(
    "chatgpt: hook only parses /boss shortcuts, no non-boss command interception",
  );
}

/** Observe the session going idle (turn finished, waiting for input). */
export function observeSessionIdle(): ActionResult<never> {
  return capabilityUnsupported("chatgpt: no idle signal source");
}

/** Observe the user aborting the running turn. */
export function observeSessionAbort(): ActionResult<never> {
  return capabilityUnsupported("chatgpt: no abort channel");
}
