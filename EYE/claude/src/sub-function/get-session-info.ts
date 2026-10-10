// Claude Code host implementation of capability "get.session_info"
// (design docs/Debug.md §3). Backed by Claude Code's transcript tree
// (~/.claude/projects/<slug>/<session>.jsonl) plus the observed-session index
// written by the hook forwarder: single-session fetches and session LISTING
// are real (id + title). The status view (a busy map) is NOT — Claude Code
// exposes no session status API, so it returns a stable, specific unsupported
// result (Architecture.md §5): never fake a busy map we cannot observe.

import { getClaudeHostContext } from "../claude-context.js";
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
  const { adapter } = getClaudeHostContext();
  try {
    if (input.status === true) {
      return capabilityUnsupported("claude: no session status/busy map API (Claude Code exposes no status endpoint)");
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
