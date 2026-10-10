// DeepSeek Harness host implementation of capability "set.agent_md"
// (set-agentMd): inject or replace the [openboss]:start..end fingerprint block
// at the very top of the dsh global AGENTS.md ($DSH_HOME/AGENTS.md, default
// ~/.dsh/AGENTS.md), so every new session knows OpenBoss the moment it
// starts. The content is passed through from Center — the plugin never
// generates or records it.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { capabilityError } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  SetAgentMdInput,
  SetAgentMdValue,
} from "./contract.js";
import {
  AGENT_MD_END_MARKER,
  AGENT_MD_START_MARKER,
  applyAgentMdBlock,
  blockBounds,
  wrapAgentMdBlock,
} from "./agents-md.js";
import { agentMdPath } from "./agent-md-path.js";

export const capability: CapabilityDescriptor = {
  name: "set.agent_md",
  event: "set.agent_md",
  file: "set-agent-md.ts",
};

export async function setAgentMd(
  _ctx: CapabilityContext,
  input: SetAgentMdInput,
): Promise<ActionResult<SetAgentMdValue>> {
  try {
    const target = agentMdPath();
    const block = wrapAgentMdBlock(input.content, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER);
    let current = "";
    let existed = false;
    try {
      current = readFileSync(target, "utf8");
      existed = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const replaced =
      existed && blockBounds(current, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER).ok;
    const out = applyAgentMdBlock(current, block, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, out, "utf8");
    return { status: "ok", value: { path: target, written: true, replaced } };
  } catch (err) {
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
