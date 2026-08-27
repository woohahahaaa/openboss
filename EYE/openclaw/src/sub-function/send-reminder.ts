// OpenClaw host implementation of capability "send.reminder" (EYE/Debug.md
// §3): a silent-session reminder from Central. Injected as an embedded agent
// run on the target session. The manager enforces the counters/cooldown
// policy before this capability ever runs; this file only delivers, and it
// correlates the injection with a fresh runId so the reminder-echo tracker can
// tell the event hook to swallow the injected message's own events instead of
// mistaking them for genuine user input.

import { randomUUID } from "node:crypto";
import { getOpenClawHostContext } from "../openclaw-context.js";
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
  const { adapter, reminderCorrelation } = getOpenClawHostContext();
  try {
    // Fresh runId per reminder: the echo suppression slot is keyed by it and
    // freed by clear() below (failure path) or by the tracker itself when the
    // echo's events arrive.
    const runId = randomUUID();
    reminderCorrelation.register(input.sessionID, input.text, runId);
    try {
      const accepted = await adapter.promptAsync(
        input.sessionID,
        [{ type: "text", text: input.text }],
        { runId },
      );
      if (!accepted) reminderCorrelation.clear(input.sessionID, runId);
    } catch (err) {
      reminderCorrelation.clear(input.sessionID, runId);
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