// OpenCode host implementation of capability "send.message" (design docs/Debug.md §3):
// inject one message into a session. The plugin only passes the content
// through — it never records or generates it (subfunctions.md 动作). The type
// field is stored for the ack so Center knows which task was executed.
// Reminder-typed messages additionally arm the echo tracker so the injected
// message is not mistaken for genuine user input.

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
  _ctx: CapabilityContext,
  input: SendMessageInput,
): Promise<ActionResult<SendMessageValue>> {
  const { adapter, reminderTracker } = getOpenCodeHostContext();
  try {
    const isReminder = input.type === REMINDER_TYPE;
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
          ...(target !== undefined ? { model: target.model, agent: target.agent } : {}),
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