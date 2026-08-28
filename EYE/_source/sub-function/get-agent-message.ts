// Canonical _source implementation of capability "get.agent_message"
// (design docs/Debug.md §3). Hosts replace this file with a real implementation that
// reads from the agent software; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).
//
// Shape contract: this file exports a `capability` descriptor and a named
// execute function (`getAgentMessage`, ctx-first). Host files MUST keep the
// same filename, the same export names and the same signature so the shared
// manager's static imports always resolve (Architecture.md §2).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetAgentMessageInput,
  GetAgentMessageValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.agent_message",
  event: "get.agent_message",
  file: "get-agent-message.ts",
};

export async function getAgentMessage(
  _ctx: CapabilityContext,
  _input: GetAgentMessageInput,
): Promise<ActionResult<GetAgentMessageValue>> {
  return notImplementedSource();
}
