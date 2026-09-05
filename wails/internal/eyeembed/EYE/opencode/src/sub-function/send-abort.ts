// OpenCode host implementation of capability "send.abort" (design docs/Debug.md §3):
// a stop command for a session.

import { getOpenCodeHostContext } from "../opencode-context.js";
import { capabilityError } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendAbortInput,
  SendAbortValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "send.abort",
  event: "send.abort",
  file: "send-abort.ts",
};

export async function sendAbort(
  _ctx: CapabilityContext,
  input: SendAbortInput,
): Promise<ActionResult<SendAbortValue>> {
  const { adapter } = getOpenCodeHostContext();
  try {
    const aborted = await adapter.abortSession(input.sessionID);
    return { status: "ok", value: { aborted } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
