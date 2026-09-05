// Canonical _source implementation of capability "get.session_message"
// (design docs/Debug.md §3). Hosts replace this file with a real
// implementation that archives session-lifecycle events intercepted by the
// host plugin (opencode/openclaw/workbuddy record into the shared
// sessionLifecycle archive; chatgpt answers unsupported because its session
// events arrive via a separate hook-forwarder process). The canonical version
// returns a stable "unsupported" result so a host that never wired an
// implementation cannot fake success (Architecture.md §5).
//
// Shape contract: this file exports a `capability` descriptor and a named
// execute function (`getSessionMessage`, ctx-first). Host files MUST keep the
// same filename, the same export names and the same signature so the shared
// manager's static imports always resolve (Architecture.md §2).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetSessionMessageInput,
  GetSessionMessageValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.session_message",
  event: "get.session_message",
  file: "get-session-message.ts",
};

export async function getSessionMessage(
  _ctx: CapabilityContext,
  _input: GetSessionMessageInput,
): Promise<ActionResult<GetSessionMessageValue>> {
  return notImplementedSource();
}