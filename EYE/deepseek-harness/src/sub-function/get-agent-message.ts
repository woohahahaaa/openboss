// DeepSeek Harness host implementation of capability "get.agent_message"
// (design docs/Debug.md §3). Answered from the shared MessageArchive, which
// the session-event translator fills from committed assistant/message events
// while the plugin is mounted.

import { getDshHostContext } from "../dsh-context.js";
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
  const { messages } = getDshHostContext();
  try {
    const message = messages.find(input.sessionID, "assistant", input.messageID);
    return { status: "ok", value: { message } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
