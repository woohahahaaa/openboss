// ChatGPT host manifest sources (EYE/_Design Doc/Architecture.md §7). HOST file — not
// synced from _source. Shared manifest defaults live in
// EYE/_source/manifest/manifest-source.ts (plugincheck enforces that
// version/pluginDir stay equal); everything ChatGPT/Codex-specific (home
// candidates, install operations, detection rules) is defined here. Composing
// base + overrides produces the static installer manifest.json; no TypeScript
// runs at install time.
//
// Install target: the ChatGPT desktop local-plugin root (~/.agents/plugins).
// The payload (a whole codex-plugin folder) lands at $HOME/plugins/openboss-eye/,
// which is the source path the current Codex local-marketplace resolver reports
// for `./plugins/openboss-eye`; the marketplace descriptor lives at
// ~/.agents/plugins/marketplace.json (the marketplace root is $HOME). Codex
// only auto-discovers the descriptor there — a descriptor written to
// ~/.codex/marketplace.json is ignored and `plugin add openboss-eye@openboss-local`
// fails with "plugin not found in marketplace". restart is deliberately
// omitted: Center's RestartDeclared only knows a fixed set of process
// routines, so naming anything else would make the install fail.

import type { ManifestSource } from "./manifest-schema.js";
import { EYE_VERSION } from "../version.js";

/** ChatGPT local-plugin root (mirrors the _legacy/chatgpt install:
 *  <home>/marketplace.json lives under ~/.agents/plugins, and the plugin
 *  payload lands at $HOME/plugins/<plugin>). The installer resolves `<home>`
 *  to the first EXISTING candidate (or the first candidate when none exist),
 *  so a ~/.codex fallback would divert the descriptor whenever
 *  ~/.agents/plugins is missing; keep this single candidate — the copy op
 *  creates the directory. */
const CODEX_HOME_CANDIDATES = ["$HOME/.agents/plugins"] as const;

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
  // Shown in the install/upgrade success notice (Center cannot restart Codex).
  restartHint: "ChatGPT / Codex",
  // Agent-version gate: empty means "no constraint". Fill in a "[min,max]"
  // bracket range (either side optional) to make Center block installs when
  // the installed Codex/ChatGPT version falls outside it.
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
