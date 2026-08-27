// ChatGPT host implementation of capability "send.prompt" (EYE/Debug.md §3):
// an explicit task/message command. UNSUPPORTED: ChatGPT exposes no
// control-plane API to inject a message into a live conversation (unlike
// OpenCode's promptAsync), so there is no way to deliver an explicit command
// into the session. Delivering only a desktop notification would be fake
// success — the session never receives the prompt (Architecture.md §5).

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
  _input: SendPromptInput,
): Promise<ActionResult<SendPromptValue>> {
  return {
    status: "unsupported",
    reason:
      "chatgpt: no control-plane API to inject a message into a conversation (only a desktop notification is possible, which the session never receives)",
  };
}