// Claude Code host implementation of capability "send.message" (design docs/Debug.md §3):
// inject a message into a live session. Claude Code exposes NO public control
// plane for a running session (no queue/ACP-style API), so real injection is
// not possible; reminders degrade to the macOS-notification channel so quiet
// sessions still get a real nudge, while every other type reports the actual
// failure reason, which Center surfaces in the session activity log and debug
// console when "send test message" fails (Architecture.md §5: success only
// when really delivered).

import { getClaudeHostContext } from "../claude-context.js";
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
  const { adapter } = getClaudeHostContext();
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
