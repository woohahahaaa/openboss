// OpenCode host implementation of capability "get.agent_message"
// (design docs/Debug.md §3). Reads the most recent agent message (or a specific one)
// from the session via the OpenCode SDK adapter.

import { getOpenCodeHostContext } from "../opencode-context.js";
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
  const { adapter } = getOpenCodeHostContext();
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
