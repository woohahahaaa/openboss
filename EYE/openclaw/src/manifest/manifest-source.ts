// OpenClaw host manifest sources (EYE/_Design Doc/Architecture.md §7). HOST file — not
// synced from _source. Shared manifest defaults live in
// EYE/_source/manifest/manifest-source.ts (plugincheck enforces that
// version/pluginDir stay equal); everything OpenClaw-specific (home
// candidates, install operations, detection rules) is defined here. Composing
// base + overrides produces the static installer manifest.json; no TypeScript
// runs at install time.
//
// The install layout mirrors _legacy/openclaw/manifest.json so a fresh install
// of the EYE plugin lands in the exact same slot old installs occupied
// (~/.openclaw/extensions/openclaw-eye/{package.json,openclaw.plugin.json,
// dist/index.js} + openclaw.json plugins.entries.openclaw-eye).

import type { ManifestSource } from "./manifest-schema.js";
import { EYE_VERSION } from "../version.js";

/** OpenClaw home candidates, in install priority order (mirrors
 *  _legacy/openclaw/manifest.json). */
const OPENCLAW_HOME_CANDIDATES = [
  "$HOME/.openclaw/extensions",
] as const;

/** Expected plugin directory name (detect.expectedName, and the install
 *  target dir): kept as "openclaw-eye" so the old install slot is reused. */
const OPENCLAW_PLUGIN_NAME = "openclaw-eye";

/** Installed bundle path used by detect.installedFiles/versionFiles. */
const OPENCLAW_BUNDLE_PATH = "$HOME/.openclaw/extensions/openclaw-eye/dist/index.js";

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
  // Agent-version gate: empty means "no constraint". Fill in a "[min,max]"
  // bracket range (either side optional) to make Center block installs when
  // the installed OpenClaw version falls outside it.
  agentCompatible: "",
  operations: [
    // The whole plugin/ payload (package.json + openclaw.plugin.json + dist/)
    // is copied into the same directory old OpenClaw plugin installs used.
    {
      op: "copyDir",
      src: ".",
      dst: `<home>/${OPENCLAW_PLUGIN_NAME}/`,
    },
    // toolGuide: deploy the current ToolGuideText next to the plugin entry
    // (tool-guide.md) — the unified boss tool reads it at startup as its
    // description. Body is sourced live from Center at install time.
    {
      op: "toolGuide",
      dst: `<home>/${OPENCLAW_PLUGIN_NAME}/dist/tool-guide.md`,
    },
    // Register the plugin entry in openclaw.json exactly like the old install
    // did, so migration reuses the plugins.entries slot.
    {
      op: "jsonSet",
      path: "$HOME/.openclaw/openclaw.json",
      key: "plugins.entries.openclaw-eye",
      value: {
        enabled: true,
        hooks: {
          allowConversationAccess: true,
        },
      },
    },
    // set-agentMd: write the [openboss] fingerprint block at the very top of
    // the openclaw global AGENTS.md on every install (idempotent replace).
    // The block body is sourced live from Center at install time — no md
    // file is shipped in the plugin payload anymore.
    {
      op: "fetchAgentMd",
      dst: "$HOME/.openclaw/AGENTS.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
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
