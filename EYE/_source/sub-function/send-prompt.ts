// Canonical _source implementation of capability "send.prompt"
// (EYE/Debug.md §3): an explicit task/message command to the agent. Hosts
// replace this file with a real implementation; the canonical version returns
// a stable "unsupported" result so a host that never wired an implementation
// cannot fake success (Architecture.md §5).
//
// Success means the agent accepted/acknowledged the command — not that the
// downstream task completed.

import type { Part } from "../protocol.js";
import type { ActionResult, CapabilityContext, CapabilityDescriptor } from "./contract.js";

/** Input of send.prompt. */
export interface SendPromptInput {
  sessionID: string;
  parts: Part[];
  noReply?: boolean;
  requestID?: string;
}

/** Output of send.prompt: the command was acknowledged. */
export interface SendPromptOutput {
  acknowledged: true;
}

export const capability: CapabilityDescriptor = {
  name: "send.prompt",
  event: "send.prompt",
};

export async function execute(
  _input: SendPromptInput,
  _ctx: CapabilityContext,
): Promise<ActionResult<SendPromptOutput>> {
  return { status: "unsupported", reason: "not implemented at source" };
}
