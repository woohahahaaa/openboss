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
// folder) lands at $HOME/plugins/openboss-eye/, which is the source path the
// current Codex local-marketplace resolver reports for `./plugins/openboss-eye`.
// The marketplace descriptor remains under ~/.agents/plugins. restart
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
  // Agent-version gate: empty means "no constraint". Fill in a "[min,max]"
  // bracket range (either side optional) to make Center block installs when
  // the installed Codex/ChatGPT version falls outside it.
  agentCompatible: "",
  operations: [
    {
      op: "copyDir",
      src: ".",
      dst: `$HOME/plugins/${PLUGIN_INSTALL_NAME}`,
    },
    // toolGuide: deploy the current ToolGuideText next to the plugin entry
    // (tool-guide.md) — the unified boss tool reads it at startup as its
    // description. Body is sourced live from Center at install time.
    {
      op: "toolGuide",
      dst: `$HOME/plugins/${PLUGIN_INSTALL_NAME}/scripts/tool-guide.md`,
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
      `$HOME/plugins/${PLUGIN_INSTALL_NAME}/scripts/${EYE_BUNDLE_NAME}`,
    ],
    versionFiles: [
      `$HOME/plugins/${PLUGIN_INSTALL_NAME}/scripts/${EYE_BUNDLE_NAME}`,
    ],
    versionRegex: EYE_VERSION_REGEX,
    expectedName: PLUGIN_INSTALL_NAME,
  },
};
