// Canonical _source implementation of capability "get.session_info"
// (EYE/Debug.md §3). Hosts replace this file with a real implementation that
// reads from the agent software; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).

import type { OCSession } from "../protocol.js";
import type { ActionResult, CapabilityContext, CapabilityDescriptor } from "./contract.js";

/** Input of get.session_info: fetch one session, list all sessions, or read
 *  the session store status (busy map). */
export interface GetSessionInfoInput {
  sessionID?: string;
  status?: boolean;
}

/** Output of get.session_info. */
export interface GetSessionInfoOutput {
  session?: OCSession;
  sessions?: OCSession[];
}

export const capability: CapabilityDescriptor = {
  name: "get.session_info",
  event: "get.session_info",
};

export async function execute(
  _input: GetSessionInfoInput,
  _ctx: CapabilityContext,
): Promise<ActionResult<GetSessionInfoOutput>> {
  return { status: "unsupported", reason: "not implemented at source" };
}
