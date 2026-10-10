// Per-agent AGENTS.md target path for the set.agent_md / check.agent_md
// capabilities. This is the HOST-specific half of the set-agentMd feature:
// each agent software reads its own global AGENTS.md at session start, so
// each host pins its own default file here. dsh loads its user-global
// instructions from $DSH_HOME/AGENTS.md (harness home = $DSH_HOME or ~/.dsh;
// see the shared-agents-root-instructions decision). $OPENBOSS_AGENT_MD_PATH,
// when set, overrides the default (used by tests). Resolved lazily per call
// so tests can point it at a temp file after import.

import { homedir } from "node:os";
import { join } from "node:path";

/** Absolute path of the global AGENTS.md this host's agent software reads. */
export function agentMdPath(): string {
  const override = process.env.OPENBOSS_AGENT_MD_PATH;
  if (override !== undefined && override !== "") {
    return override;
  }
  const dshHome = process.env.DSH_HOME;
  const base = dshHome !== undefined && dshHome !== "" ? dshHome : join(homedir(), ".dsh");
  return join(base, "AGENTS.md");
}
