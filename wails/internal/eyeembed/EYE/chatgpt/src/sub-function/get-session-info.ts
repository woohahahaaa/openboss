// ChatGPT host implementation of capability "get.session_info"
// (design docs/Debug.md §3). Backed by Codex's conversation index (~/.codex/
// session_index.jsonl): single-session fetches and session LISTING are real
// (id + saved title). The status view (a busy map) is NOT — ChatGPT has no
// session status API, so it returns a stable, specific unsupported result
// (Architecture.md §5): never fake a busy map we cannot observe.

import { getChatGPTHostContext } from "../chatgpt-context.js";
import { capabilityError, capabilityUnsupported } from "./errors.js";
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
  const { adapter } = getChatGPTHostContext();
  try {
    if (input.status === true) {
      return capabilityUnsupported("chatgpt: no session status/busy map API (Codex exposes no status endpoint)");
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