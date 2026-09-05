// OpenClaw host implementation of capability "get.session_info"
// (design docs/Debug.md §3). Backed by the OpenClaw runtime adapter. OpenClaw has no
// busy-session status endpoint, so the status view returns an empty status
// (adapter.getStatus always resolves {}); the per-session and list views read
// the OpenClaw session store.

import { getOpenClawHostContext } from "../openclaw-context.js";
import { capabilityError } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetSessionInfoInput,
  GetSessionInfoValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.session_info",
  event: "get.session_info",
  file: "get-session-info.ts",
};

export async function getSessionInfo(
  _ctx: CapabilityContext,
  input: GetSessionInfoInput,
): Promise<ActionResult<GetSessionInfoValue>> {
  const { adapter } = getOpenClawHostContext();
  try {
    if (input.status === true) {
      const status = await adapter.getStatus();
      return { status: "ok", value: { status } };
    }
    if (input.sessionID !== undefined) {
      const session = await adapter.getSession(input.sessionID);
      return { status: "ok", value: { session } };
    }
    const sessions = await adapter.listSessions();
    return { status: "ok", value: { sessions } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}