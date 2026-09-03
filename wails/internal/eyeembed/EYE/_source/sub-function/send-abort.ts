// Canonical _source implementation of capability "send.abort"
// (design docs/Debug.md §3): a stop command for a session. Hosts replace this file
// with a real implementation; the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).
//
// Shape contract: this file exports a `capability` descriptor and a named
// execute function (`sendAbort`, ctx-first). Host files MUST keep the same
// filename, the same export names and the same signature so the shared
// manager's static imports always resolve (Architecture.md §2).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendAbortInput,
  SendAbortValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "send.abort",
  event: "send.abort",
  file: "send-abort.ts",
};

export async function sendAbort(
  _ctx: CapabilityContext,
  _input: SendAbortInput,
): Promise<ActionResult<SendAbortValue>> {
  return notImplementedSource();
}
