// WorkBuddy host implementation of capability "get.agent_message"
// (design docs/Debug.md §3). Reads the most recent agent message (or a specific one)
// from the session's on-disk JSONL transcript — the same transcript source
// _legacy/workbuddy already used for session listing.

import { getWorkBuddyHostContext } from "../workbuddy-context.js";
import { capabilityError } from "./errors.js";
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
  input: GetAgentMessageInput,
): Promise<ActionResult<GetAgentMessageValue>> {
  const { adapter } = getWorkBuddyHostContext();
  try {
    const message =
      input.messageID !== undefined
        ? await adapter.getMessage(input.sessionID, input.messageID)
        : await adapter.getLastMessage(input.sessionID, "assistant");
    return { status: "ok", value: { message } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}