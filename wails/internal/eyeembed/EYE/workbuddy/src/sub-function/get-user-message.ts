// WorkBuddy host implementation of capability "get.user_message"
// (design docs/Debug.md §3). Reads the most recent user message (or a specific one)
// from the session's on-disk JSONL transcript — the same transcript source
// _legacy/workbuddy already used for session listing.

import { getWorkBuddyHostContext } from "../workbuddy-context.js";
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
  const { adapter } = getWorkBuddyHostContext();
  try {
    const message =
      input.messageID !== undefined
        ? await adapter.getMessage(input.sessionID, input.messageID)
        : await adapter.getLastMessage(input.sessionID, "user");
    return { status: "ok", value: { message } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}