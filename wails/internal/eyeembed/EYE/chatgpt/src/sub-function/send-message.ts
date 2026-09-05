// ChatGPT host implementation of capability "send.message" (design docs/Debug.md §3):
// inject a message into a live session as a user message — the host's real
// channel into the conversation. The ChatGPT desktop app is a Codex host and
// bundles a `codex` CLI; its `queue` subcommand talks to the same local
// app-server daemon the desktop UI uses, so a queued message is read by the
// running agent exactly like a message typed by the user (see chatgpt.ts
// injectMessage / Architecture.md §5: success only when really delivered).
//
// Injection requires the desktop app to be running. Reminder-typed sends
// degrade to the macOS-notification channel when injection fails, so quiet
// sessions still get a real nudge; every other type reports the actual
// failure reason, which Center surfaces in the session activity log and debug
// console when "send test message" fails.

import { getChatGPTHostContext } from "../chatgpt-context.js";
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
  const { adapter } = getChatGPTHostContext();
  try {
    await adapter.injectMessage(input.sessionID, input.content);
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    if (input.type === REMINDER_TYPE) {
      try {
        await adapter.notify("OpenBoss 提醒", input.content);
        return { status: "ok", value: { accepted: true } };
      } catch (notifyErr) {
        return capabilityError(`${errorMessage(err)}；通知投递也失败：${errorMessage(notifyErr)}`);
      }
    }
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}