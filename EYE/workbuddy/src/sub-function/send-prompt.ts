// WorkBuddy host implementation of capability "send.prompt" (EYE/Debug.md §3):
// an explicit task/message command. Success = the agent accepted the command,
// not that the downstream task completed. The message is injected via the
// cbc --serve control plane, exactly like _legacy/workbuddy.

import { getWorkBuddyHostContext } from "../workbuddy-context.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendPromptInput,
  SendPromptValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "send.prompt",
  event: "send.prompt",
  file: "send-prompt.ts",
};

export async function sendPrompt(
  _ctx: CapabilityContext,
  input: SendPromptInput,
): Promise<ActionResult<SendPromptValue>> {
  const { adapter } = getWorkBuddyHostContext();
  try {
    await adapter.promptAsync(input.sessionID, input.parts, {
      noReply: input.noReply ?? false,
    });
    return { status: "ok", value: { accepted: true } };
  } catch (err) {
    return { status: "error", error: errorMessage(err) };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}