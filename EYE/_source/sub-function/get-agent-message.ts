// Canonical _source implementation of capability "get.agent_message"
// (EYE/Debug.md §3). Hosts replace this file with a real implementation that
// reads from the agent software; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).

import type { ActionResult, CapabilityContext, CapabilityDescriptor } from "./contract.js";

/** Input of get.agent_message: the session whose last agent message to fetch. */
export interface GetAgentMessageInput {
  sessionID: string;
}

/** Output of get.agent_message. */
export interface GetAgentMessageOutput {
  messageID?: string;
  role: "assistant";
  text?: string;
  model?: string;
  ts?: number;
}

export const capability: CapabilityDescriptor = {
  name: "get.agent_message",
  event: "get.agent_message",
};

export async function execute(
  _input: GetAgentMessageInput,
  _ctx: CapabilityContext,
): Promise<ActionResult<GetAgentMessageOutput>> {
  return { status: "unsupported", reason: "not implemented at source" };
}
