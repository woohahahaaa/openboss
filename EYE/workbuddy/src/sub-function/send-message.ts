// WorkBuddy host implementation of capability "send.message" (design docs/Debug.md §3):
// inject one message into a session. The plugin only passes the content
// through — it never records or generates it (subfunctions.md 动作). The type
// field is stored for the ack so Central knows which task was executed.
// Reminder-typed messages additionally arm the echo-correlation tracker (and
// keep the run's SSE stream subscribed) so the injected message's echo is not
// mistaken for genuine user input; every other type is injected as-is.

import { getWorkBuddyHostContext } from "../workbuddy-context.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendMessageInput,
  SendMessageValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "send.message",
  event: "send.message",
  file: "send-message.ts",
};

const REMINDER_TYPE = "reminder";

export async function sendMessage(
  _ctx: CapabilityContext,
  input: SendMessageInput,
): Promise<ActionResult<SendMessageValue>> {
  const { adapter, reminderTracker, subscribeRun } = getWorkBuddyHostContext();
  try {
    const isReminder = input.type === REMINDER_TYPE;
    // WorkBuddy reminders prefer the model of the session's most recent user
    // message (resolveSessionTarget reads the transcript); when the transcript
    // cannot tell, the injection falls back to the server default model.
    const target = isReminder ? await adapter.resolveSessionTarget(input.sessionID) : undefined;
    if (isReminder) {
      // Keep the run's SSE stream subscribed: the injected message fires echo
      // events the tracker must swallow (subscribeRun is idempotent and never
      // rejects), and register the exact text so the stream handler can tell
      // the echo apart from genuine user input.
      await subscribeRun(input.sessionID);
      reminderTracker.register(input.sessionID, input.content, input.sessionID);
    }
    try {
      const accepted = await adapter.promptAsync(
        input.sessionID,
        [{ type: "text", text: input.content }],
        {
          noReply: false,
          ...(target !== undefined
            ? {
                model: { provider: target.model.providerID, model: target.model.modelID },
                ...(target.agent !== undefined ? { agent: target.agent } : {}),
              }
            : {}),
        },
      );
      if (!accepted && isReminder) reminderTracker.clear(input.sessionID, input.sessionID);
    } catch (err) {
      if (isReminder) reminderTracker.clear(input.sessionID, input.sessionID);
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
