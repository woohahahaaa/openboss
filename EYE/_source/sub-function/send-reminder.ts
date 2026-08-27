// Canonical _source implementation of capability "send.reminder"
// (EYE/Debug.md §3): a silent-session reminder from Central. Hosts replace
// this file with a real implementation; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).
//
// The reminder policy (counters/cooldown) is enforced by the shared manager;
// this capability only delivers one reminder text to the agent.

import type { ActionResult, CapabilityContext, CapabilityDescriptor } from "./contract.js";

/** Input of send.reminder. */
export interface SendReminderInput {
  sessionID: string;
  text: string;
  requestID?: string;
  /** Unix-seconds cooldown deadline carried by Central, when present. */
  suppressUntil?: number;
}

/** Output of send.reminder: the reminder was acknowledged. */
export interface SendReminderOutput {
  acknowledged: true;
}

export const capability: CapabilityDescriptor = {
  name: "send.reminder",
  event: "send.reminder",
};

export async function execute(
  _input: SendReminderInput,
  _ctx: CapabilityContext,
): Promise<ActionResult<SendReminderOutput>> {
  return { status: "unsupported", reason: "not implemented at source" };
}
