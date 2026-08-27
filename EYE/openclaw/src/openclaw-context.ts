// Host-context holder for the OpenClaw EYE package. The shared manager calls
// the sub-functions with only the fixed CapabilityContext, so host-specific
// dependencies (the OpenClaw runtime adapter, the reminder-echo correlation
// tracker, the workspace directory) are provided through this module-level
// holder, set by openboss-EYE.ts at plugin registration. Tests set it with
// mocks.

import type { OpenClawAdapter } from "./openclaw.js";
import type { ReminderCorrelationTracker } from "./reminder-correlation.js";

export interface OpenClawHostContext {
  adapter: OpenClawAdapter;
  /** Blocks the injected reminder's own echo from counting as real user
   *  activity (_legacy/openclaw/src/reminder-correlation.ts semantics). */
  reminderCorrelation: ReminderCorrelationTracker;
  /** This host's workspace directory; attached to event payloads so Central
   *  can route reminders to the plugin that owns each session. */
  workspaceDir: string;
}

let current: OpenClawHostContext | undefined;

/** Set the host context once at plugin registration (idempotent). */
export function setOpenClawHostContext(ctx: OpenClawHostContext): void {
  current = ctx;
}

/** Get the host context; throws when the plugin was never initialized. */
export function getOpenClawHostContext(): OpenClawHostContext {
  if (current === undefined) {
    throw new Error("EYE: openclaw host context not initialized");
  }
  return current;
}