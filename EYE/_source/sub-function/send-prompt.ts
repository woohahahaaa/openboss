// Canonical _source implementation of capability "send.prompt"
// (EYE/Debug.md §3): an explicit task/message command to the agent. Hosts
// replace this file with a real implementation; the canonical version returns
// a stable "unsupported" result so a host that never wired an implementation
// cannot fake success (Architecture.md §5).
//
// Success means the agent accepted/acknowledged the command — not that the
// downstream task completed.
//
// Shape contract: this file exports a `capability` descriptor and a named
// execute function (`sendPrompt`, ctx-first). Host files MUST keep the same
// filename, the same export names and the same signature so the shared
// manager's static imports always resolve (Architecture.md §2).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SendPromptInput,
  SendPromptValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "send.prompt",
  event: "send.prompt",
  file: "send-prompt.ts",
};

export async function sendPrompt(
  _ctx: CapabilityContext,
  _input: SendPromptInput,
): Promise<ActionResult<SendPromptValue>> {
  return notImplementedSource();
}
