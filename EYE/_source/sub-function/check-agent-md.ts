// Canonical _source implementation of capability "check.agent_md"
// (set-agentMd). Hosts replace this file with a real implementation that
// reads the agent's own AGENTS.md and reports whether the
// [openboss]:start..end fingerprint block is missing or content-mismatched
// (shared logic in ./agents-md.js); the canonical version returns a stable
// "unsupported" result so a host that never wired an implementation cannot
// fake success (Architecture.md §5).
//
// Shape contract: this file exports a `capability` descriptor and a named
// execute function (`checkAgentMd`, ctx-first). Host files MUST keep the same
// filename, the same export names and the same signature so the shared
// manager's static imports always resolve (Architecture.md §2).

import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  CheckAgentMdInput,
  CheckAgentMdValue,
} from "./contract.js";
import { notImplementedSource } from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "check.agent_md",
  event: "check.agent_md",
  file: "check-agent-md.ts",
};

export async function checkAgentMd(
  _ctx: CapabilityContext,
  _input: CheckAgentMdInput,
): Promise<ActionResult<CheckAgentMdValue>> {
  return notImplementedSource();
}