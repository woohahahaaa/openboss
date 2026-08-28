// Per-agent AGENTS.md target path for the set.agent_md / check.agent_md
// capabilities. This is the HOST-specific half of the set-agentMd feature:
// each agent software reads its own global AGENTS.md at session start, so
// each host pins its own default file here. $OPENBOSS_AGENT_MD_PATH, when
// set, overrides the default (used by tests and by manual path iteration —
// user said "先随便写死，后面手动迭代"). Resolved lazily per call so tests
// can point it at a temp file after import.

import { homedir } from "node:os";
import { join } from "node:path";

/** Absolute path of the global AGENTS.md this host's agent software reads. */
export function agentMdPath(): string {
  const override = process.env.OPENBOSS_AGENT_MD_PATH;
  if (override !== undefined && override !== "") {
    return override;
  }
  return join(homedir(), ".config", "opencode", "AGENTS.md");
}
