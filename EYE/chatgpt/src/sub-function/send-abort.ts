// ChatGPT host implementation of capability "send.abort" (design docs/Debug.md §3):
// a stop command for a session. UNSUPPORTED: ChatGPT exposes no control-plane
// API to abort or stop a running Codex session, so there is no real channel
// to deliver the stop command (Architecture.md §5: never fake success).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendAbortInput,
  SendAbortValue,
} from "./contract.js";
import { capabilityUnsupported } from "./errors.js";

export const capability: CapabilityDescriptor = {
  name: "send.abort",
  event: "send.abort",
  file: "send-abort.ts",
};

export async function sendAbort(
  _ctx: CapabilityContext,
  _input: SendAbortInput,
): Promise<ActionResult<SendAbortValue>> {
  return capabilityUnsupported("chatgpt: no control-plane API to abort or stop a Codex session");
}