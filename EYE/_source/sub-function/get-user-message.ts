// Canonical _source implementation of capability "get.user_message"
// (design docs/Debug.md §3). Hosts replace this file with a real implementation that
// reads from the agent software; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).
//
// Shape contract: this file exports a `capability` descriptor and a named
// execute function (`getUserMessage`, ctx-first). Host files MUST keep the
// same filename, the same export names and the same signature so the shared
// manager's static imports always resolve (Architecture.md §2).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetUserMessageInput,
  GetUserMessageValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.user_message",
  event: "get.user_message",
  file: "get-user-message.ts",
};

export async function getUserMessage(
  _ctx: CapabilityContext,
  _input: GetUserMessageInput,
): Promise<ActionResult<GetUserMessageValue>> {
  return notImplementedSource();
}
