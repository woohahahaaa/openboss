// emit-plugin-files.ts — materializes the Codex plugin payload under plugin/
// from the checked-in templates under payload/ plus the bundle's EYE_VERSION.
//
// ChatGPT/Codex has no in-process plugin loader (EYE/_Design Doc/Architecture.md §8), so
// the deliverable is a codex-plugin folder with the official layout
// (https://developers.openai.com/codex/plugins/build):
//
//   .codex-plugin/plugin.json   metadata (skills/mcpServers/hooks refs)
//   .mcp.json                   boss + boss_stop MCP servers (external Node)
//   hooks.json                  lifecycle hooks → scripts/openboss-EYE.js --hook
//   resources/skills/boss/      Codex skill teaching /boss shortcuts
//   commands/boss/              command.json + run shim (quiet threshold CLI)
//   marketplace.json            local marketplace entry for ChatGPT desktop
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
  "hooks.json",
  "marketplace.json",
  "resources/skills/boss/SKILL.md",
  "commands/boss/command.json",
  "commands/boss/run",
];

for (const rel of STATIC_FILES) {
  const from = join(templateRoot, rel);
  const to = join(pluginRoot, rel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

// plugin.json: template with the version placeholder substituted from the
// shared EYE_VERSION constant (single source of truth, see src/version.ts).
const template = readFileSync(join(templateRoot, ".codex-plugin", "plugin.json.tmpl"), "utf8");
if (!template.includes("%EYE_VERSION%")) {
  throw new Error("plugin.json.tmpl does not contain %EYE_VERSION% placeholder");
}
if (!template.includes("%HOOKS%")) {
  throw new Error("plugin.json.tmpl does not contain %HOOKS% placeholder");
}
const hooks = JSON.parse(readFileSync(join(templateRoot, "hooks.json"), "utf8"));
const pluginJson = template
  .replaceAll("%EYE_VERSION%", EYE_VERSION)
  .replace("%HOOKS%", JSON.stringify(hooks, null, 2).replace(/^/gm, "  "));
const target = join(pluginRoot, ".codex-plugin", "plugin.json");
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, pluginJson, "utf8");

console.log(`[emit-plugin-files] wrote codex-plugin payload under plugin/ (version=${EYE_VERSION})`);
