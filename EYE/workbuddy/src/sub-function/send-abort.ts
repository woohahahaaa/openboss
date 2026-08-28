// WorkBuddy host implementation of capability "send.abort" (design docs/Debug.md §3):
// a stop command for a session. The run is deleted through the cbc --serve
// control plane; the SSE subscription is (re)started so the run's terminal
// events reach Central.

import { getWorkBuddyHostContext } from "../workbuddy-context.js";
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
  const { adapter, subscribeRun } = getWorkBuddyHostContext();
  try {
    // Ensure the run's stream is watched (best-effort, never rejects) so its
    // abort/completed events are reported to Central.
    await subscribeRun(input.sessionID);
    const aborted = await adapter.abortSession(input.sessionID);
    return { status: "ok", value: { aborted } };
  } catch (err) {
    return { status: "error", error: errorMessage(err) };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}