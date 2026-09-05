// OpenClaw host implementation of capability "get.agent_message"
// (design docs/Debug.md §3).
//
// OpenClaw exposes NO session-message-read API through its plugin runtime, so
// this capability returns a stable, explicit `unsupported` result — it must
// never fake a message or report success it cannot deliver (Architecture.md
// §5: unsupported is stable and specific, never conflated with a transient
// disconnect).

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
  return capabilityUnsupported("openclaw host has no message-read API");
}