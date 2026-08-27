// Canonical _source implementation of capability "send.reminder"
// (EYE/Debug.md §3): a silent-session reminder from Central. Hosts replace
// this file with a real implementation; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).
//
// The reminder policy (counters/cooldown) is enforced by the shared manager;
// this capability only delivers one reminder text to the agent.
//
// Shape contract: this file exports a `capability` descriptor and a named
// execute function (`sendReminder`, ctx-first). Host files MUST keep the same
// filename, the same export names and the same signature so the shared
// manager's static imports always resolve (Architecture.md §2).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendReminderInput,
  SendReminderValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "send.reminder",
  event: "send.reminder",
  file: "send-reminder.ts",
};

export async function sendReminder(
  _ctx: CapabilityContext,
  _input: SendReminderInput,
): Promise<ActionResult<SendReminderValue>> {
  return notImplementedSource();
}
