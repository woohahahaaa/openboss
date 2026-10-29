// Claude Code host manifest sources (EYE/_Design Doc/Architecture.md §7). HOST file — not
// synced from _source. Shared manifest defaults live in
// EYE/_source/manifest/manifest-source.ts (plugincheck enforces that
// version/pluginDir stay equal); everything Claude Code-specific (install
// operations, detection rules) is defined here. Composing base + overrides
// produces the static installer manifest.json; no TypeScript runs at install
// time.
//
// Install target: a self-contained local marketplace under
// ~/.claude/openboss-marketplace/. The payload (a whole Claude Code plugin
// folder) lands at <marketplace>/openboss-eye/, the marketplace descriptor at
// <marketplace>/.claude-plugin/marketplace.json, and two jsonSet ops register
// the marketplace (extraKnownMarketplaces.openboss-local) and enable the
// plugin (enabledPlugins["openboss-eye@openboss-local"]) in
// ~/.claude/settings.json. Claude Code registers a `directory` marketplace in
// place and loads a relative-path plugin in place, so no `claude` CLI and no
// network are needed at install time; a running session picks the change up on
// the next start (or /reload-plugins). restart is deliberately omitted:
// Center's RestartDeclared only knows a fixed set of process routines, so
// naming anything else would make the install fail.

import type { ManifestSource } from "./manifest-schema.js";
import { EYE_VERSION } from "../version.js";

/** Local marketplace root (created by the copyDir op). */
const MARKETPLACE_DIR = "$HOME/.claude/openboss-marketplace";

/** Registered marketplace name; the plugin id becomes
 *  `openboss-eye@openboss-local` (no dots, so the jsonSet dotted key is
 *  unambiguous). */
const MARKETPLACE_NAME = "openboss-local";

/** Installed plugin directory name (inside the marketplace root). */
const PLUGIN_INSTALL_NAME = "openboss-eye";

/** Plugin id enable key in settings.json enabledPlugins. */
const PLUGIN_ID = `${PLUGIN_INSTALL_NAME}@${MARKETPLACE_NAME}`;

/** Bundled EYE daemon filename (detect.expectedName match). */
const EYE_BUNDLE_NAME = "openboss-EYE.js";

/** Regex extracting EYE_VERSION from the installed bundle. */
const EYE_VERSION_REGEX = 'EYE_VERSION\\s*=\\s*"([^"]+)"';

/** Claude Code view of the shared defaults: the shared fields (version,
 *  pluginDir) plus Claude-specific install roots. */
export const baseManifestSource: ManifestSource = {
  version: EYE_VERSION,
  pluginDir: "plugin",
};

/** Claude Code-specific overrides. Fixed export name `agentManifestOverrides`
 *  (every agent package ships it; plugincheck depends on the name). Compose
 *  with baseManifestSource via compose-manifest.ts; the result must validate
 *  and reference real payload files. */
export const agentManifestOverrides: ManifestSource = {
  agent: "claude",
  restartHint: "Claude Code",
  operations: [
    {
      op: "copyDir",
      src: ".",
      dst: `${MARKETPLACE_DIR}/${PLUGIN_INSTALL_NAME}`,
    },
    // toolGuide: deploy the current ToolGuideText next to the plugin entry
    // (tool-guide.md) — the unified boss tool reads it at startup as its
    // description. Body is sourced live from Center at install time.
    {
      op: "toolGuide",
      dst: `${MARKETPLACE_DIR}/${PLUGIN_INSTALL_NAME}/scripts/tool-guide.md`,
    },
    {
      op: "copy",
      src: "marketplace.json",
      dst: `${MARKETPLACE_DIR}/.claude-plugin/marketplace.json`,
    },
    // Register the local marketplace (directory source) so Claude Code reads
    // the marketplace in place — no clone, no network.
    {
      op: "jsonSet",
      path: "$HOME/.claude/settings.json",
      key: `extraKnownMarketplaces.${MARKETPLACE_NAME}`,
      value: {
        source: {
          source: "directory",
          path: MARKETPLACE_DIR,
        },
      },
    },
    // Enable the plugin for the user (user scope, every project).
    {
      op: "jsonSet",
      path: "$HOME/.claude/settings.json",
      key: `enabledPlugins.${PLUGIN_ID}`,
      value: true,
    },
    // set-agentMd: write the [openboss] fingerprint block at the very top of
    // Claude Code's global memory file on every install (idempotent replace).
    // The block body is sourced live from Center at install time — no md file
    // is shipped in the plugin payload anymore.
    {
      op: "fetchAgentMd",
      dst: "$HOME/.claude/CLAUDE.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
    },
  ],
  detect: {
    installedFiles: [
      `${MARKETPLACE_DIR}/${PLUGIN_INSTALL_NAME}/scripts/${EYE_BUNDLE_NAME}`,
    ],
    versionFiles: [
      `${MARKETPLACE_DIR}/${PLUGIN_INSTALL_NAME}/scripts/${EYE_BUNDLE_NAME}`,
    ],
    versionRegex: EYE_VERSION_REGEX,
    expectedName: PLUGIN_INSTALL_NAME,
  },
};
