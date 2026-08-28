// Canonical _source implementation of capability "send.message": inject one
// message into a session. _source stubs return the stable "unsupported"
// result; each host package ships its real implementation using the agent
// SDK adapter (Architecture.md §5).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendMessageInput,
  SendMessageValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "send.message",
  event: "send.message",
  file: "send-message.ts",
};

export async function sendMessage(
  _ctx: CapabilityContext,
  _input: SendMessageInput,
): Promise<ActionResult<SendMessageValue>> {
  return notImplementedSource();
}