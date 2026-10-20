// OpenCode host manifest sources (EYE/_Design Doc/Architecture.md §7). HOST file — not
// synced from _source. Shared manifest defaults live in
// EYE/_source/manifest/manifest-source.ts (plugincheck enforces that
// version/pluginDir stay equal); everything OpenCode-specific (home
// candidates, install operations, detection rules) is defined here. Composing
// base + overrides produces the static installer manifest.json; no TypeScript
// runs at install time.

import type { ManifestSource } from "./manifest-schema.js";
import { EYE_VERSION } from "../version.js";

/** OpenCode home candidates, in install priority order (mirrors
 *  EYE/opencode/OpenCode 2.x/manifest.json). */
const OPENCODE_HOME_CANDIDATES = [
  "$XDG_CONFIG_HOME/opencode",
  "$HOME/.config/opencode",
  "$HOME/.opencode",
] as const;

/** Expected plugin filename (detect.expectedName). */
const OPENCODE_PLUGIN_NAME = "openboss-EYE.js";

/** Regex extracting EYE_VERSION from the installed bundle. */
const EYE_VERSION_REGEX = 'EYE_VERSION\\s*=\\s*"([^"]+)"';

/** OpenCode view of the shared defaults: the shared fields (version,
 *  pluginDir) plus OpenCode-specific install roots. */
export const baseManifestSource: ManifestSource = {
  version: EYE_VERSION,
  pluginDir: "plugin",
  homeCandidates: [...OPENCODE_HOME_CANDIDATES],
};

/** OpenCode-specific overrides. Fixed export name `agentManifestOverrides`
 *  (every agent package ships it; plugincheck depends on the name). Compose
 *  with baseManifestSource via compose-manifest.ts; the result must validate
 *  and reference real payload files. */
export const agentManifestOverrides: ManifestSource = {
  agent: "opencode",
  operations: [
    {
      op: "copy",
      src: OPENCODE_PLUGIN_NAME,
      dst: `<home>/plugins/${OPENCODE_PLUGIN_NAME}`,
    },
    // toolGuide: deploy the current ToolGuideText next to the plugin entry
    // (tool-guide.md) — the unified boss tool reads it at startup as its
    // description. Body is sourced live from Center at install time.
    {
      op: "toolGuide",
      dst: "<home>/plugins/tool-guide.md",
    },
    // set-agentMd: write the [openboss] fingerprint block at the very top of
    // the opencode global AGENTS.md on every install (idempotent replace).
    // The block body is sourced live from Center at install time — no md
    // file is shipped in the plugin payload anymore.
    {
      op: "fetchAgentMd",
      dst: "<home>/AGENTS.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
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
  // 不声明 restart：统一由安装成功弹窗要求用户自己彻底退出再打开.装完由
  // Center 悄悄 SIGTERM 再拉起会把用户正在用的会话掐掉，而弹窗又让人再退一
  // 次——两件事互相矛盾。要让自动重启回来，就在这里恢复 restart 声明。
};
