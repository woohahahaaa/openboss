// OpenClaw host implementation of capability "get.user_message"
// (design docs/Debug.md §3).
//
// OpenClaw exposes NO session-message-read API through its plugin runtime, so
// this capability returns a stable, explicit `unsupported` result — it must
// never fake a message or report success it cannot deliver (Architecture.md
// §5: unsupported is stable and specific, never conflated with a transient
// disconnect).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetUserMessageInput,
  GetUserMessageValue,
} from "./contract.js";
import { capabilityUnsupported } from "./errors.js";

export const capability: CapabilityDescriptor = {
  name: "get.user_message",
  event: "get.user_message",
  file: "get-user-message.ts",
};

export async function getUserMessage(
  _ctx: CapabilityContext,
  _input: GetUserMessageInput,
): Promise<ActionResult<GetUserMessageValue>> {
  return capabilityUnsupported("openclaw host has no message-read API");
}