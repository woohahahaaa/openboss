// Canonical _source implementation of capability "send.abort"
// (EYE/Debug.md §3): a stop command for a session. Hosts replace this file
// with a real implementation; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).

import type { ActionResult, CapabilityContext, CapabilityDescriptor } from "./contract.js";

/** Input of send.abort. */
export interface SendAbortInput {
  sessionID: string;
  requestID?: string;
}

/** Output of send.abort: the stop command was acknowledged. */
export interface SendAbortOutput {
  acknowledged: true;
}

export const capability: CapabilityDescriptor = {
  name: "send.abort",
  event: "send.abort",
};

export async function execute(
  _input: SendAbortInput,
  _ctx: CapabilityContext,
): Promise<ActionResult<SendAbortOutput>> {
  return { status: "unsupported", reason: "not implemented at source" };
}
