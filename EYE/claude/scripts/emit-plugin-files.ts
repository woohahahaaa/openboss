// emit-plugin-files.ts — materializes the Claude Code plugin payload under
// plugin/ from the checked-in templates under payload/ plus the bundle's
// EYE_VERSION.
//
// Claude Code plugins run their JavaScript as external processes (EYE/_Design
// Doc/Architecture.md §8), so the deliverable is a standard Claude Code plugin
// folder (https://code.claude.com/docs/en/plugins):
//
//   .claude-plugin/plugin.json  metadata (default locations carry the rest)
//   .mcp.json                   openboss-eye MCP server (external Node)
//   hooks/hooks.json            lifecycle hooks → scripts/openboss-EYE.js --hook
//   skills/boss/SKILL.md        skill teaching the boss MCP tool
//   commands/boss.md            /openboss-eye:boss command → boss MCP tool
//   marketplace.json            marketplace descriptor (installed to
//                               <marketplace>/.claude-plugin/marketplace.json)
//   scripts/openboss-EYE.js     the bundled EYE daemon (written by bun build)
//
// The bundle is emitted by the build step right after this script; all other
// files are copied verbatim from payload/. plugin.json is generated from its
// template so its version can never drift from EYE_VERSION.

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EYE_VERSION } from "../src/version.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const templateRoot = join(packageRoot, "payload");
const pluginRoot = join(packageRoot, "plugin");

/** Static payload files copied byte-for-byte from payload/ (relative paths). */
const STATIC_FILES: ReadonlyArray<string> = [
  ".mcp.json",
  "hooks/hooks.json",
  "marketplace.json",
  "skills/boss/SKILL.md",
  "commands/boss.md",
];

for (const rel of STATIC_FILES) {
  const from = join(templateRoot, rel);
  const to = join(pluginRoot, rel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

// plugin.json: template with the version placeholder substituted from the
// shared EYE_VERSION constant (single source of truth, see src/version.ts).
const template = readFileSync(join(templateRoot, ".claude-plugin", "plugin.json.tmpl"), "utf8");
if (!template.includes("%EYE_VERSION%")) {
  throw new Error("plugin.json.tmpl does not contain %EYE_VERSION% placeholder");
}
const pluginJson = template
  .replaceAll("%EYE_VERSION%", EYE_VERSION);
const target = join(pluginRoot, ".claude-plugin", "plugin.json");
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, pluginJson, "utf8");

console.log(`[emit-plugin-files] wrote claude-plugin payload under plugin/ (version=${EYE_VERSION})`);
