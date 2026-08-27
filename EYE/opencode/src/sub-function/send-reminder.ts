// OpenCode host implementation of capability "send.reminder" (EYE/Debug.md §3):
// a silent-session reminder from Central. Injected as a user-role message so
// the session answers it; answered by the same model the user was last
// chatting with. The manager enforces the counters/cooldown policy before this
// capability ever runs; the reminder-echo tracker here lets the event hook
// swallow the injected message so it is not mistaken for genuine user input.

import { getOpenCodeHostContext } from "../opencode-context.js";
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
  const { adapter, reminderTracker } = getOpenCodeHostContext();
  try {
    // Answer with the model the user was last chatting with, not the server
    // default. resolveSessionTarget is best-effort: if it finds nothing we
    // fall back to the default model so the reminder still goes out.
    const target = await adapter.resolveSessionTarget(input.sessionID);
    reminderTracker.register(input.sessionID, input.text);
    try {
      const accepted = await adapter.promptAsync(
        input.sessionID,
        [{ type: "text", text: input.text }],
        {
          noReply: false,
          ...(target !== undefined ? { model: target.model, agent: target.agent } : {}),
        },
      );
      if (!accepted) reminderTracker.clear(input.sessionID);
    } catch (err) {
      reminderTracker.clear(input.sessionID);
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
