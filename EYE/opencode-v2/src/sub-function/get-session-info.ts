// OpenCode host implementation of capability "get.session_info"
// (design docs/Debug.md §3). Backed by the OpenCode SDK adapter; single-session fetches
// are enriched with the model from the session's most recent user message.

import { getOpenCodeHostContext } from "../opencode-context.js";
import { openChamberArchive } from "../openchamber-archive.js";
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
  const { adapter } = getOpenCodeHostContext();
  try {
    if (input.status === true) {
      const status = await adapter.getStatus();
      return { status: "ok", value: { status } };
    }
    if (input.sessionID !== undefined) {
      const session = await adapter.getSession(input.sessionID);
      return {
        status: "ok",
        value: { session: session === undefined ? undefined : openChamberArchive.apply(session) },
      };
    }
    const sessions = await adapter.listSessions();
    return { status: "ok", value: { sessions: openChamberArchive.applyAll(sessions) } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
