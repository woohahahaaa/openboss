// OpenCode host implementation of capability "check.agent_md" (set-agentMd):
// read the opencode global AGENTS.md and report whether the
// [openboss]:start..end fingerprint block is missing, plus its body hash when
// present. The eye reports facts only — whether the block drifted from the
// configured text is Central's judgement, never this plugin's.

import { readFileSync } from "node:fs";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  CheckAgentMdInput,
  CheckAgentMdValue,
} from "./contract.js";
import {
  AGENT_MD_END_MARKER,
  AGENT_MD_START_MARKER,
  agentMdHash,
  blockBounds,
  extractAgentMdBody,
} from "./agents-md.js";
import { agentMdPath } from "./agent-md-path.js";

export const capability: CapabilityDescriptor = {
  name: "check.agent_md",
  event: "check.agent_md",
  file: "check-agent-md.ts",
};

export async function checkAgentMd(
  _ctx: CapabilityContext,
  _input: CheckAgentMdInput,
): Promise<ActionResult<CheckAgentMdValue>> {
  try {
    const target = agentMdPath();
    let text: string | undefined;
    try {
      text = readFileSync(target, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (text === undefined) {
      return { status: "ok", value: { path: target, missing: true } };
    }
    // A left-over start marker without a complete block (half fingerprint)
    // is mismatch, not missing: central renders it as the orange warning.
    if (!blockBounds(text, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER).ok) {
      if (text.includes(AGENT_MD_START_MARKER)) {
        return { status: "ok", value: { path: target, missing: false, hash: "", content: text } };
      }
      return { status: "ok", value: { path: target, missing: true, content: text } };
    }
    const body = extractAgentMdBody(text, AGENT_MD_START_MARKER, AGENT_MD_END_MARKER);
    if (body === undefined) {
      if (text.includes(AGENT_MD_START_MARKER)) {
        return { status: "ok", value: { path: target, missing: false, hash: "", content: text } };
      }
      return { status: "ok", value: { path: target, missing: true, content: text } };
    }
    return {
      status: "ok",
      value: { path: target, missing: false, hash: agentMdHash(body), content: text },
    };
  } catch (err) {
    return { status: "error", error: errorMessage(err) };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}