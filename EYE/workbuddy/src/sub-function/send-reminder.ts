// WorkBuddy host implementation of capability "send.reminder" (EYE/Debug.md §3):
// a silent-session reminder from Central. Injected as a message into the run
// via the cbc --serve control plane, exactly like _legacy/workbuddy. The
// manager enforces the counters/cooldown policy before this capability ever
// runs; the reminder-correlation tracker here registers the exact text so the
// SSE stream handler (events.ts) can swallow the injected message's echo and
// not mistake it for genuine user input.

import { getWorkBuddyHostContext } from "../workbuddy-context.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendReminderInput,
  SendReminderValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "send.reminder",
  event: "send.reminder",
  file: "send-reminder.ts",
};

export async function sendReminder(
  _ctx: CapabilityContext,
  input: SendReminderInput,
): Promise<ActionResult<SendReminderValue>> {
  const { adapter, reminderTracker, subscribeRun } = getWorkBuddyHostContext();
  try {
    // Keep the run's SSE stream subscribed: the injected message fires echo
    // events the tracker must swallow, and the stream reports the run's
    // reply activity. subscribeRun is idempotent and never rejects.
    await subscribeRun(input.sessionID);
    // WorkBuddy reminders are injected with the server default model: the
    // old plugin's resolveSessionTarget was a stub, so there is no reliable
    // model attribution to answer with (see workbuddy-context.ts).
    reminderTracker.register(input.sessionID, input.text, input.sessionID);
    try {
      const accepted = await adapter.promptAsync(
        input.sessionID,
        [{ type: "text", text: input.text }],
        { noReply: false },
      );
      if (!accepted) reminderTracker.clear(input.sessionID, input.sessionID);
    } catch (err) {
      reminderTracker.clear(input.sessionID, input.sessionID);
      throw err;
    }
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    return { status: "error", error: errorMessage(err) };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}