// ChatGPT host manifest sources (EYE/_Design Doc/Architecture.md §7). HOST file — not
// synced from _source. Shared manifest defaults live in
// EYE/_source/manifest/manifest-source.ts (plugincheck enforces that
// version/pluginDir stay equal); everything ChatGPT/Codex-specific (home
// candidates, install operations, detection rules) is defined here. Composing
// base + overrides produces the static installer manifest.json; no TypeScript
// runs at install time.
//
// Install target: the ChatGPT desktop local-plugin root the old plugin used
// (~/.agents/plugins — the local plugin marketplace + per-plugin dirs), with
// ~/.codex as the fallback candidate. The payload (a whole codex-plugin
// folder) lands at <home>/plugins/openboss-eye/ and the marketplace entry is
// refreshed, exactly where _legacy/chatgpt installed its openboss-eye. restart
// is deliberately omitted: Center's RestartDeclared only knows opencode and
// openclaw routines, so naming anything else would make the install fail.

import type { ManifestSource } from "./manifest-schema.js";
import { EYE_VERSION } from "../version.js";

/** ChatGPT local-plugin roots, in install priority order (mirrors the
 *  _legacy/chatgpt install: <home>/plugins/<plugin>/ + <home>/marketplace.json
 *  live under ~/.agents/plugins; ~/.codex is Codex's own plugin home). */
const CODEX_HOME_CANDIDATES = [
  "$HOME/.agents/plugins",
  "$HOME/.codex",
] as const;

/** Installed plugin directory name (kept from the old openboss-eye so EYE
 *  replaces the previous install 1:1). */
const PLUGIN_INSTALL_NAME = "openboss-eye";

/** Bundled EYE daemon filename (detect.expectedName match). */
const EYE_BUNDLE_NAME = "openboss-EYE.js";

/** Regex extracting EYE_VERSION from the installed bundle. */
const EYE_VERSION_REGEX = 'EYE_VERSION\\s*=\\s*"([^"]+)"';

/** ChatGPT view of the shared defaults: the shared fields (version,
 *  pluginDir) plus ChatGPT-specific install roots. */
export const baseManifestSource: ManifestSource = {
  version: EYE_VERSION,
  pluginDir: "plugin",
  homeCandidates: [...CODEX_HOME_CANDIDATES],
};

/** ChatGPT-specific overrides. Fixed export name `agentManifestOverrides`
 *  (every agent package ships it; plugincheck depends on the name). Compose
 *  with baseManifestSource via compose-manifest.ts; the result must validate
 *  and reference real payload files. */
export const agentManifestOverrides: ManifestSource = {
  agent: "chatgpt",
  operations: [
    {
      op: "copyDir",
      src: ".codex-plugin",
      dst: `<home>/plugins/${PLUGIN_INSTALL_NAME}/.codex-plugin`,
    },
    {
      op: "copyDir",
      src: "commands",
      dst: `<home>/plugins/${PLUGIN_INSTALL_NAME}/commands`,
    },
    {
      op: "copyDir",
      src: "hooks",
      dst: `<home>/plugins/${PLUGIN_INSTALL_NAME}/hooks`,
    },
    {
      op: "copyDir",
      src: "resources",
      dst: `<home>/plugins/${PLUGIN_INSTALL_NAME}/resources`,
    },
    {
      op: "copyDir",
      src: "scripts",
      dst: `<home>/plugins/${PLUGIN_INSTALL_NAME}/scripts`,
    },
    {
      op: "copy",
      src: ".mcp.json",
      dst: `<home>/plugins/${PLUGIN_INSTALL_NAME}/.mcp.json`,
    },
    {
      op: "copy",
      src: "marketplace.json",
      dst: "<home>/marketplace.json",
    },
    // set-agentMd: write the [openboss] fingerprint block at the very top of
    // the codex global AGENTS.md on every install (idempotent replace).
    // The block body is sourced live from Center at install time — no md
    // file is shipped in the plugin payload anymore.
    {
      op: "fetchAgentMd",
      dst: "$HOME/.codex/AGENTS.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
    },
  ],
  detect: {
    installedFiles: [
      `<home>/plugins/${PLUGIN_INSTALL_NAME}/scripts/${EYE_BUNDLE_NAME}`,
    ],
    versionFiles: [
      `<home>/plugins/${PLUGIN_INSTALL_NAME}/scripts/${EYE_BUNDLE_NAME}`,
    ],
    versionRegex: EYE_VERSION_REGEX,
    expectedName: PLUGIN_INSTALL_NAME,
  },
};
