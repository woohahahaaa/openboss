// ChatGPT host implementation of capability "get.user_message"
// (design docs/Debug.md §3). UNSUPPORTED: ChatGPT exposes no API to read a
// conversation's message bodies — transcripts live in app-private storage the
// plugin cannot reach, so any fabricated message would be fake success
// (Architecture.md §5). Only the conversation INDEX is readable (session ids
// + titles, via get.session_info); message content is not.

import { capabilityUnsupported } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetUserMessageInput,
  GetUserMessageValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.user_message",
  event: "get.user_message",
  file: "get-user-message.ts",
};

export async function getUserMessage(
  _ctx: CapabilityContext,
  _input: GetUserMessageInput,
): Promise<ActionResult<GetUserMessageValue>> {
  return capabilityUnsupported(
    "chatgpt: no message-reading API (transcripts live in app-private storage; only the conversation index is readable)",
  );
}