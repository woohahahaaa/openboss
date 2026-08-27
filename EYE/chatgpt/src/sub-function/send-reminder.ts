// ChatGPT host implementation of capability "send.reminder" (EYE/Debug.md §3):
// a silent-session reminder from Central. ChatGPT cannot receive a message
// inside the conversation, so the reminder text is delivered through the
// host's only real channel: a macOS notification (the same delivery the old
// bridge used). accepted:true means the notification was dispatched — the
// user actually sees the text, so this is not a fake success. The manager
// enforces the counters/cooldown policy before this capability ever runs.
//
// Reminder-echo suppression: N/A on this host. Notifications are delivered
// OUTSIDE the conversation and therefore generate no Codex hook event, so
// there is no injected echo to swallow (unlike OpenCode's user-message
// injection, which needs a reminderTracker).

import { getChatGPTHostContext } from "../chatgpt-context.js";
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
  const { adapter } = getChatGPTHostContext();
  try {
    await adapter.notify("OpenBoss 提醒", input.text);
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    return { status: "error", error: errorMessage(err) };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}