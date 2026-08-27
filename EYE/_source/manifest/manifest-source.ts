// Canonical manifest SHARED base (EYE/Architecture.md §7, layer 1).
//
// This file defines only agent-agnostic shared manifest defaults. Per-agent
// fields (homeCandidates, operations, detect, restart) are supplied by each
// agent package's OWN src/manifest/manifest-source.ts (a host file) which
// exports `baseManifestSource` (extending these shared defaults) and
// `agentManifestOverrides`. plugincheck enforces that a host's shared fields
// (version, pluginDir) never drift from this file.
//
// Composing produces the static installer manifest.json that Central consumes;
// no TypeScript runs at install time.

import type { ManifestSource } from "./manifest-schema.js";

/** Shared EYE plugin version. Each agent's installed bundle carries the same
 *  literal in its `EYE_VERSION` constant (see detect.versionRegex). */
export const EYE_VERSION = "0.1.0";

/** Install payload directory, relative to the manifest file. */
export const PLUGIN_DIR = "plugin";

/** Agent-agnostic shared defaults. Host packages extend this with their own
 *  homeCandidates; version and pluginDir must stay equal to this file. */
export const baseManifestSource: ManifestSource = {
  version: EYE_VERSION,
  pluginDir: PLUGIN_DIR,
};