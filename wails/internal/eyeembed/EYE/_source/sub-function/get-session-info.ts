// Canonical _source implementation of capability "get.session_info"
// (design docs/Debug.md §3). Hosts replace this file with a real implementation that
// reads from the agent software; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).
//
// Shape contract: this file exports a `capability` descriptor and a named
// execute function (`getSessionInfo`, ctx-first). Host files MUST keep the
// same filename, the same export names and the same signature so the shared
// manager's static imports always resolve (Architecture.md §2).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetSessionInfoInput,
  GetSessionInfoValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.session_info",
  event: "get.session_info",
  file: "get-session-info.ts",
};

export async function getSessionInfo(
  _ctx: CapabilityContext,
  _input: GetSessionInfoInput,
): Promise<ActionResult<GetSessionInfoValue>> {
  return notImplementedSource();
}