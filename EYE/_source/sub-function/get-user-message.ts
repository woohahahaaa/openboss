// Canonical _source implementation of capability "get.user_message"
// (EYE/Debug.md §3). Hosts replace this file with a real implementation that
// reads from the agent software; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).

import type { ActionResult, CapabilityContext, CapabilityDescriptor } from "./contract.js";

/** Input of get.user_message: the session whose last user message to fetch. */
export interface GetUserMessageInput {
  sessionID: string;
}

/** Output of get.user_message. */
export interface GetUserMessageOutput {
  messageID?: string;
  role: "user";
  text?: string;
  model?: string;
  ts?: number;
}

export const capability: CapabilityDescriptor = {
  name: "get.user_message",
  event: "get.user_message",
};

export async function execute(
  _input: GetUserMessageInput,
  _ctx: CapabilityContext,
): Promise<ActionResult<GetUserMessageOutput>> {
  return { status: "unsupported", reason: "not implemented at source" };
}
