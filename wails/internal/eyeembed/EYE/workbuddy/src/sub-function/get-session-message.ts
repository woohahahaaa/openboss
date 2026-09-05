// WorkBuddy host implementation of capability "get.session_message": the
// session-side lifecycle interception archive (subFunction 监控表 session 列).
// Session events (stop/idle/abort/deleted) are intercepted in-process by
// openboss-EYE.ts (wrapped send) and written to the shared sessionLifecycle
// archive; this capability answers from it — never actively fetched.

import { sessionLifecycle } from "../session-lifecycle.js";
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
  input: GetSessionMessageInput,
): Promise<ActionResult<GetSessionMessageValue>> {
  return {
    status: "ok",
    value: { sessionID: input.sessionID, lifecycle: sessionLifecycle.snapshot(input.sessionID) },
  };
}