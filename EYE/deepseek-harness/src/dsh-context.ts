// Host-context holder for the dsh EYE package. The shared manager calls the
// sub-functions with only the fixed CapabilityContext, so host-specific
// dependencies (the dsh plugin context, the title cache, the message archive,
// the reminder-echo tracker) are provided through this module-level holder,
// set by openboss-EYE.ts when the Cordis plugin applies. Tests set it with
// mocks.

import type { DshContext } from "./dsh-types.js";
import type { MessageArchive } from "./message-archive.js";
import type { TitleCache } from "./title-cache.js";
import type { ReminderEchoTracker } from "./reminder-correlation.js";

export interface DshHostContext {
  /** The live dsh plugin context (sessions / agents / tools). */
  ctx: DshContext;
  /** Session-title cache shared with the event translator. */
  titles: TitleCache;
  /** Bounded user/agent message archive for the get-* capabilities. */
  messages: MessageArchive;
  /** Blocks the injected reminder's own echo from counting as real user
   *  activity. */
  reminderEcho: ReminderEchoTracker;
  /** This host's base directory (process cwd at plugin mount); attached to
   *  event payloads so Center can route reminders to the plugin that owns
   *  each session. */
  directory: string;
}

let current: DshHostContext | undefined;

/** Set the host context once at plugin registration (idempotent). */
export function setDshHostContext(ctx: DshHostContext): void {
  current = ctx;
}

/** Get the host context; throws when the plugin was never initialized. */
export function getDshHostContext(): DshHostContext {
  if (current === undefined) {
    throw new Error("EYE: deepseek-harness host context not initialized");
  }
  return current;
}
