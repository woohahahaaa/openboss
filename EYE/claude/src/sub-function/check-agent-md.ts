// Claude Code host implementation of capability "check.agent_md" (set-agentMd):
// read Claude Code's global memory file (~/.claude/CLAUDE.md) and report
// whether the [openboss]:start..end fingerprint block is missing, plus its
// body hash when present. The eye reports facts only — whether the block
// drifted from the configured text is Center's judgement, never this plugin's.

import { readFileSync } from "node:fs";
import { capabilityError } from "./errors.js";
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

// Cap the AGENTS.md content we echo back over the WS check frame: large
// files (mega-byte guides, embedded docs) would otherwise bloat every
// periodic re-check. When the file is bigger than this we still report the
// fingerprint facts (path/missing/hash) but drop `content`, so the sidebar
// status renders and the preview button just stays disabled.
const MAX_AGENT_MD_PREVIEW_BYTES = 256 * 1024;

export async function checkAgentMd(
  _ctx: CapabilityContext,
  _input: CheckAgentMdInput,
): Promise<ActionResult<CheckAgentMdValue>> {
  try {
    const target = agentMdPath();
    let text: string | undefined;
    try {
      const raw = readFileSync(target, "utf8");
      text = raw.length > MAX_AGENT_MD_PREVIEW_BYTES ? undefined : raw;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (text === undefined) {
      return { status: "ok", value: { path: target, missing: true } };
    }
    // A left-over start marker without a complete block (half fingerprint)
    // is mismatch, not missing: center renders it as the orange warning.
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
    return capabilityError(errorMessage(err));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
