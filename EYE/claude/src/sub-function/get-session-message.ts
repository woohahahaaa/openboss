// Claude Code host implementation of capability "get.session_message": the
// session-side lifecycle interception archive. UNSUPPORTED in the MCP
// process: Claude Code's session lifecycle events are forwarded by a
// separate short-lived hook-forwarder process over HTTP (/api/eye/hook),
// so no session event ever reaches this process to be archived. (Architecture
// §5: never fake success — an empty archive would lie about interception.)

import { capabilityUnsupported } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetSessionMessageInput,
  GetSessionMessageValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.session_message",
  event: "get.session_message",
  file: "get-session-message.ts",
};

export async function getSessionMessage(
  _ctx: CapabilityContext,
  _input: GetSessionMessageInput,
): Promise<ActionResult<GetSessionMessageValue>> {
  return capabilityUnsupported(
    "claude: session lifecycle events arrive via the separate hook-forwarder process, not the MCP eye — no in-process interception to archive",
  );
}
