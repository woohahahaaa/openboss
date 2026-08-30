// ChatGPT host implementation of capability "send.message" (design docs/Debug.md §3):
// reminder-typed messages are delivered as a macOS notification — the host's
// only real channel into the user's attention. Every other type is
// unsupported: ChatGPT exposes no control-plane API to inject a message into a
// live conversation, so delivering only a desktop notification would be fake
// success (Architecture.md §5).
//
// The unsupported reason is the canonical, user-facing message that Center
// surfaces in the session activity log when "send test message" fails — keep
// it short and in the user's voice ("ChatGPT 不支持推送消息到session") rather
// than the developer-facing "chatgpt: no control-plane API…" phrasing.

import { getChatGPTHostContext } from "../chatgpt-context.js";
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
  if (input.type !== REMINDER_TYPE) {
    return {
      status: "unsupported",
      reason: "ChatGPT 不支持推送消息到session",
    };
  }
  const { adapter } = getChatGPTHostContext();
  try {
    await adapter.notify("OpenBoss 提醒", input.content);
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    return { status: "error", error: errorMessage(err) };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}