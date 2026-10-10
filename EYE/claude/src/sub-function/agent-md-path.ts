// Per-agent memory-file path for the set.agent_md / check.agent_md
// capabilities. This is the HOST-specific half of the set-agentMd feature:
// Claude Code reads its global memory file (~/.claude/CLAUDE.md) at session
// start, so this host pins that default here. $OPENBOSS_AGENT_MD_PATH, when
// set, overrides the default (used by tests and by manual path iteration).
// Resolved lazily per call so tests can point it at a temp file after import.

import { homedir } from "node:os";
import { join } from "node:path";

/** Absolute path of the global memory file this host's agent software reads. */
export function agentMdPath(): string {
  const override = process.env.OPENBOSS_AGENT_MD_PATH;
  if (override !== undefined && override !== "") {
    return override;
  }
  return join(homedir(), ".claude", "CLAUDE.md");
}
