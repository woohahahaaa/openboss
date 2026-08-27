// OpenClaw host manifest sources (EYE/Architecture.md §7). HOST file — not
// synced from _source. Shared manifest defaults live in
// EYE/_source/manifest/manifest-source.ts (plugincheck enforces that
// version/pluginDir stay equal); everything OpenClaw-specific (home
// candidates, install operations, detection rules) is defined here. Composing
// base + overrides produces the static installer manifest.json; no TypeScript
// runs at install time.
//
// The install layout mirrors bridge/openclaw/manifest.json so a fresh install
// of the EYE plugin lands in the exact same slot old installs occupied
// (~/.openclaw/extensions/openclaw-bridge/{package.json,openclaw.plugin.json,
// dist/index.js} + openclaw.json plugins.entries.openclaw-bridge).

import type { ManifestSource } from "./manifest-schema.js";
import { EYE_VERSION } from "../version.js";

/** OpenClaw home candidates, in install priority order (mirrors
 *  bridge/openclaw/manifest.json). */
const OPENCLAW_HOME_CANDIDATES = [
  "$HOME/.openclaw/extensions",
] as const;

/** Expected plugin directory name (detect.expectedName, and the install
 *  target dir): kept as "openclaw-bridge" so the old install slot is reused. */
const OPENCLAW_PLUGIN_NAME = "openclaw-bridge";

/** Installed bundle path used by detect.installedFiles/versionFiles. */
const OPENCLAW_BUNDLE_PATH = "$HOME/.openclaw/extensions/openclaw-bridge/dist/index.js";

/** Regex extracting EYE_VERSION from the installed bundle. */
const EYE_VERSION_REGEX = 'EYE_VERSION\\s*=\\s*"([^"]+)"';

/** OpenClaw view of the shared defaults: the shared fields (version,
 *  pluginDir) plus OpenClaw-specific install roots. */
export const baseManifestSource: ManifestSource = {
  version: EYE_VERSION,
  pluginDir: "plugin",
  homeCandidates: [...OPENCLAW_HOME_CANDIDATES],
};

/** OpenClaw-specific overrides. Fixed export name `agentManifestOverrides`
 *  (every agent package ships it; plugincheck depends on the name). Compose
 *  with baseManifestSource via compose-manifest.ts; the result must validate
 *  and reference real payload files. */
export const agentManifestOverrides: ManifestSource = {
  agent: "openclaw",
  operations: [
    // The whole plugin/ payload (package.json + openclaw.plugin.json + dist/)
    // is copied into the same directory old OpenClaw bridge installs used.
    {
      op: "copyDir",
      src: ".",
      dst: `<home>/${OPENCLAW_PLUGIN_NAME}/`,
    },
    // Register the plugin entry in openclaw.json exactly like the old install
    // did, so migration reuses the plugins.entries slot.
    {
      op: "jsonSet",
      path: "$HOME/.openclaw/openclaw.json",
      key: "plugins.entries.openclaw-bridge",
      value: {
        enabled: true,
        hooks: {
          allowConversationAccess: true,
        },
      },
    },
  ],
  detect: {
    installedFiles: [OPENCLAW_BUNDLE_PATH],
    versionFiles: [OPENCLAW_BUNDLE_PATH],
    versionRegex: EYE_VERSION_REGEX,
    expectedName: OPENCLAW_PLUGIN_NAME,
  },
  restart: { process: "openclaw" },
};