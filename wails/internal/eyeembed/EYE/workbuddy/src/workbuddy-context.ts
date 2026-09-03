// Host-context holder for the WorkBuddy EYE package. The shared manager calls
// the sub-functions with only the fixed CapabilityContext, so host-specific
// dependencies (the HTTP/transcript adapter, the reminder-echo correlation
// tracker, and the SSE subscription loop) are provided through this
// module-level holder, set once by openboss-EYE.ts at startup. Tests set it
// with mocks.

import type { WorkBuddyAdapter } from "./workbuddy.js";
import type { ReminderCorrelationTracker } from "./events.js";

export interface WorkBuddyHostContext {
  adapter: WorkBuddyAdapter;
  /** Subscribe the plugin to a run's SSE stream so activity (including the
   *  injected reminder echo) is reported and swallowed. Best-effort and
   *  idempotent per run; never rejects. */
  subscribeRun: (runID: string) => Promise<void>;
  /** Reminder-echo correlation: matches an injected reminder-typed message's
   *  text against the run's SSE stream so the plugin can tell its own echo
   *  apart from genuine user input (events.ts). send-message registers before
   *  injecting and clears on failure. */
  reminderTracker: ReminderCorrelationTracker;
}

let current: WorkBuddyHostContext | undefined;

/** Set the host context once at plugin startup (idempotent). */
export function setWorkBuddyHostContext(ctx: WorkBuddyHostContext): void {
  current = ctx;
}

/** Get the host context; throws when the plugin was never initialized. */
export function getWorkBuddyHostContext(): WorkBuddyHostContext {
  if (current === undefined) {
    throw new Error("EYE: workbuddy host context not initialized");
  }
  return current;
}