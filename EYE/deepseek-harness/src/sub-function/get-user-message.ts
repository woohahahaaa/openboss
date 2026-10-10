// DeepSeek Harness host implementation of capability "get.user_message"
// (design docs/Debug.md §3). Answered from the shared MessageArchive, which
// the session-event translator fills from committed user/message events while
// the plugin is mounted. A session that produced no committed user message in
// that window reports nothing rather than faking history.

import { getDshHostContext } from "../dsh-context.js";
import { capabilityError } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetUserMessageInput,
  GetUserMessageValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.user_message",
  event: "get.user_message",
  file: "get-user-message.ts",
};

export async function getUserMessage(
  _ctx: CapabilityContext,
  input: GetUserMessageInput,
): Promise<ActionResult<GetUserMessageValue>> {
  const { messages } = getDshHostContext();
  try {
    const message = messages.find(input.sessionID, "user", input.messageID);
    return { status: "ok", value: { message } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
