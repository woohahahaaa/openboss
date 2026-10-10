// Host-context holder for the OpenCode EYE package. The shared manager calls
// the sub-functions with only the fixed CapabilityContext, so host-specific
// dependencies (the SDK adapter, the reminder-echo tracker) are provided
// through this module-level holder, set once by openboss-EYE.ts at startup.
// Tests set it with mocks.

import type { OpenCodeAdapter } from "./opencode.js";
import type { ReminderTracker } from "./events.js";

export interface OpenCodeHostContext {
  adapter: OpenCodeAdapter;
  reminderTracker: ReminderTracker;
}

let current: OpenCodeHostContext | undefined;

/** Set the host context once at plugin startup (idempotent). */
export function setOpenCodeHostContext(ctx: OpenCodeHostContext): void {
  current = ctx;
}

/** Get the host context; throws when the plugin was never initialized. */
export function getOpenCodeHostContext(): OpenCodeHostContext {
  if (current === undefined) {
    throw new Error("EYE: opencode host context not initialized");
  }
  return current;
}
