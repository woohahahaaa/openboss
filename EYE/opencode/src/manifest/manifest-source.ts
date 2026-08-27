// Canonical manifest sources (EYE/Architecture.md §7, layer 1): agent-
// agnostic shared defaults plus the opencode agent's overrides. Pure data —
// composing them produces the static installer manifest that Central consumes.
// The generated manifest.json is a static file; no TypeScript runs at install
// time.

import type { ManifestSource } from "./manifest-schema.js";

/** Shared EYE plugin version. The installed bundle carries the same value in
 *  its `EYE_VERSION` constant (see detect.versionRegex). */
export const EYE_VERSION = "0.1.0";

/** OpenCode home candidates, in install priority order (mirrors
 *  bridge/opencode/manifest.json). */
export const OPENCODE_HOME_CANDIDATES = [
  "$XDG_CONFIG_HOME/opencode",
  "$HOME/.config/opencode",
  "$HOME/.opencode",
] as const;

/** Install payload directory, relative to the manifest file. */
export const PLUGIN_DIR = "plugin";

/** Expected plugin filename (detect.expectedName). */
export const OPENCODE_PLUGIN_NAME = "openboss-EYE.js";

/** Regex extracting EYE_VERSION from the installed bundle. */
export const EYE_VERSION_REGEX = 'EYE_VERSION\\s*=\\s*"([^"]+)"';

/** Agent-agnostic shared defaults. Agent-specific fields (agent, operations,
 *  detect, restart) are supplied by the per-agent overrides. */
export const baseManifest: ManifestSource = {
  version: EYE_VERSION,
  pluginDir: PLUGIN_DIR,
  homeCandidates: [...OPENCODE_HOME_CANDIDATES],
};

/** OpenCode-specific overrides. Compose with baseManifest via
 *  compose-manifest.ts; the result must validate and reference real payload
 *  files. */
export const opencodeOverrides: ManifestSource = {
  agent: "opencode",
  version: EYE_VERSION,
  pluginDir: PLUGIN_DIR,
  operations: [
    {
      op: "copy",
      src: OPENCODE_PLUGIN_NAME,
      dst: `<home>/plugins/${OPENCODE_PLUGIN_NAME}`,
    },
  ],
  detect: {
    installedFiles: OPENCODE_HOME_CANDIDATES.map(
      (home) => `${home}/plugins/${OPENCODE_PLUGIN_NAME}`,
    ),
    versionFiles: OPENCODE_HOME_CANDIDATES.map(
      (home) => `${home}/plugins/${OPENCODE_PLUGIN_NAME}`,
    ),
    versionRegex: EYE_VERSION_REGEX,
    expectedName: OPENCODE_PLUGIN_NAME,
  },
  restart: { process: "opencode" },
};
