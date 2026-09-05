// ChatGPT host implementation of capability "get.agent_message"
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
  GetAgentMessageInput,
  GetAgentMessageValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.agent_message",
  event: "get.agent_message",
  file: "get-agent-message.ts",
};

export async function getAgentMessage(
  _ctx: CapabilityContext,
  _input: GetAgentMessageInput,
): Promise<ActionResult<GetAgentMessageValue>> {
  return capabilityUnsupported(
    "chatgpt: no message-reading API (transcripts live in app-private storage; only the conversation index is readable)",
  );
}