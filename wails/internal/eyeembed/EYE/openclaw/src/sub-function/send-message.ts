// OpenClaw host implementation of capability "send.message" (design docs/Debug.md §3):
// inject one message into a session. The plugin only passes the content
// through — it never records or generates it (subfunctions.md 动作). The type
// field is stored for the ack so Center knows which task was executed.
// Reminder-typed messages additionally arm the reminder-echo correlation so
// the injected message's own hook events are swallowed instead of being
// mistaken for genuine user input. Success = the agent accepted the command,
// not that the downstream task completed.

import { randomUUID } from "node:crypto";
import { getOpenClawHostContext } from "../openclaw-context.js";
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
  const { adapter, reminderCorrelation } = getOpenClawHostContext();
  const isReminder = input.type === REMINDER_TYPE;
  // Fresh runId per injection: the reminder-echo suppression slot is keyed by
  // it and freed by clear() (failure path) or by the tracker itself when the
  // echo's hook events arrive. Only reminders register a slot — other types
  // are plain injections with no echo to suppress.
  const runId = isReminder ? randomUUID() : undefined;
  try {
    if (runId !== undefined) {
      reminderCorrelation.register(input.sessionID, input.content, runId);
    }
    try {
      const accepted = await adapter.promptAsync(
        input.sessionID,
        [{ type: "text", text: input.content }],
        { noReply: false, ...(runId !== undefined ? { runId } : {}) },
      );
      if (!accepted && runId !== undefined) reminderCorrelation.clear(input.sessionID, runId);
    } catch (err) {
      if (runId !== undefined) reminderCorrelation.clear(input.sessionID, runId);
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
