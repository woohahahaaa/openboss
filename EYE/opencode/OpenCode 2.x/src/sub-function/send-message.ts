// OpenCode host implementation of capability "send.message" (design docs/Debug.md §3):
// inject one message into a session. The plugin only passes the content
// through — it never records or generates it (subfunctions.md 动作). The type
// field is stored for the ack so Center knows which task was executed.
// Reminder-typed messages additionally arm the echo tracker so the injected
// message is not mistaken for genuine user input, and are skipped while a
// previous reminder is still waiting for delivery (a busy session must not
// accumulate a reminder backlog that lands in a burst when the turn ends).

import { getOpenCodeHostContext } from "../opencode-context.js";
import { capabilityError } from "./errors.js";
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
  ctx: CapabilityContext,
  input: SendMessageInput,
): Promise<ActionResult<SendMessageValue>> {
  const { adapter, reminderTracker } = getOpenCodeHostContext();
  try {
    const isReminder = input.type === REMINDER_TYPE;
    if (isReminder && reminderTracker.hasOutstandingReminder(input.sessionID)) {
      // A reminder injected earlier is still queued in the session's inbox (the
      // turn is busy): injecting another one would only pile up a backlog that
      // lands in a burst when the turn ends. Center's count and cooldown keep
      // advancing; the next quiet window retries once this one is delivered.
      ctx.debug?.({
        event: "reminder.skipped",
        kind: capability.name,
        sessionID: input.sessionID,
        detail: "previous reminder not delivered yet",
      });
      return { status: "ok", value: { accepted: true } };
    }
    const target = isReminder ? await adapter.resolveSessionTarget(input.sessionID) : undefined;
    if (isReminder) {
      reminderTracker.register(input.sessionID, input.content);
    }
    try {
      const accepted = await adapter.promptAsync(
        input.sessionID,
        [{ type: "text", text: input.content }],
        {
          noReply: false,
          ...(target !== undefined ? { model: target.model } : {}),
        },
      );
      if (!accepted && isReminder) reminderTracker.clear(input.sessionID);
    } catch (err) {
      if (isReminder) reminderTracker.clear(input.sessionID);
      throw err;
    }
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}