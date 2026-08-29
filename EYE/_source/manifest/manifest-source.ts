// Canonical manifest SHARED base (EYE/_Design Doc/Architecture.md §7, layer 1).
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

/** Source-owned major.minor — the x.y of every agent's x.y.z version. Agents
 *  own only the patch digit z (their EYE_VERSION's trailing segment); the
 *  x.y part must always equal this value (plugincheck enforces it). Bump here
 *  for shared protocol/capability changes. */
export const EYE_MAJOR_MINOR = "0.1";

/** Install payload directory, relative to the manifest file. */
export const PLUGIN_DIR = "plugin";

/** Agent-agnostic shared defaults. Host packages extend this with their own
 *  homeCandidates; version and pluginDir must stay equal to this file. */
export const baseManifestSource: ManifestSource = {
  version: EYE_VERSION,
  pluginDir: PLUGIN_DIR,
};
