// Canonical _source implementation of capability "set.agent_md"
// (set-agentMd). Hosts replace this file with a real implementation that
// writes the [openboss]:start..end fingerprint block into the agent's own
// AGENTS.md (using shared logic from ./agents-md.js); the canonical version
// returns a stable "unsupported" result so a host that never wired an
// implementation cannot fake success (Architecture.md §5).
//
// Shape contract: this file exports a `capability` descriptor and a named
// execute function (`setAgentMd`, ctx-first). Host files MUST keep the same
// filename, the same export names and the same signature so the shared
// manager's static imports always resolve (Architecture.md §2).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SetAgentMdInput,
  SetAgentMdValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "set.agent_md",
  event: "set.agent_md",
  file: "set-agent-md.ts",
};

export async function setAgentMd(
  _ctx: CapabilityContext,
  _input: SetAgentMdInput,
): Promise<ActionResult<SetAgentMdValue>> {
  return notImplementedSource();
}