// WorkBuddy host manifest sources (EYE/_Design Doc/Architecture.md §7). HOST file — not
// synced from _source. Shared manifest defaults live in
// EYE/_source/manifest/manifest-source.ts (plugincheck enforces that
// version/pluginDir stay equal); everything WorkBuddy-specific (home
// candidates, install operations, detection rules) is defined here. Composing
// base + overrides produces the static installer manifest.json; no TypeScript
// runs at install time.
//
// The installed plugin folder mirrors _legacy/workbuddy's install shape: the
// payload is copied into the WorkBuddy marketplace at
// <home>/plugins/marketplaces/openboss-local/plugins/openboss-EYE, the local
// marketplace is registered in known_marketplaces.json, and the plugin is
// enabled in settings.json. Agent runtime versioning comes from the
// `EYE_VERSION` literal inside the bundled plugin/bin/openboss-EYE.js.

import type { ManifestSource } from "./manifest-schema.js";
import { EYE_VERSION } from "../version.js";

/** WorkBuddy home candidates, in install priority order (mirrors
 *  _legacy/workbuddy/manifest.json). */
const WORKBUDDY_HOME_CANDIDATES = ["$HOME/.workbuddy"] as const;

/** Plugin folder name inside the local marketplace. Must match
 *  `.codebuddy-plugin/plugin.json`'s `name` and the enabledPlugins key. */
const WORKBUDDY_PLUGIN_ID = "openboss-EYE";

/** Local marketplace key registered in known_marketplaces.json. */
const MARKETPLACE = "openboss-local";

/** Installed bundle path relative to the plugin folder. */
const PLUGIN_BUNDLE = "bin/openboss-EYE.js";

/** WorkBuddy's own plugin cache: the copy the app actually loads. The
 *  marketplace folder is only the source it imports from, and it imports on
 *  its own schedule (in practice: almost never), so the installer writes this
 *  cache itself and repoints installed_plugins.json. */
const RUNTIME_CACHE_ROOT = `$HOME/.workbuddy/plugins/cache/${MARKETPLACE}/${WORKBUDDY_PLUGIN_ID}`;

/** WorkBuddy's record of which cached version is enabled. */
const INSTALLED_RECORD = "$HOME/.workbuddy/plugins/installed_plugins.json";

/** Record key inside installed_plugins.json (its value is an entry array). */
const INSTALLED_RECORD_KEY = `plugins.${WORKBUDDY_PLUGIN_ID}@${MARKETPLACE}`;

/** Regex extracting EYE_VERSION from the installed bundle. */
const EYE_VERSION_REGEX = 'EYE_VERSION\\s*=\\s*"([^"]+)"';

/** WorkBuddy view of the shared defaults: the shared fields (version,
 *  pluginDir) plus WorkBuddy-specific install roots. */
export const baseManifestSource: ManifestSource = {
  version: EYE_VERSION,
  pluginDir: "plugin",
  homeCandidates: [...WORKBUDDY_HOME_CANDIDATES],
};

/** WorkBuddy-specific overrides. Fixed export name `agentManifestOverrides`
 *  (every agent package ships it; plugincheck depends on the name). Compose
 *  with baseManifestSource via compose-manifest.ts; the result must validate
 *  and reference real payload files. */
export const agentManifestOverrides: ManifestSource = {
  agent: "workbuddy",
  // Shown in the install/upgrade success notice: Center cannot restart the
  // host app, and the agent id ("workbuddy") is not the user-facing app name.
  restartHint: "WorkBuddy",
  // Agent-version gate: empty means "no constraint". Fill in a "[min,max]"
  // bracket range (either side optional) to make Center block installs when
  // the installed WorkBuddy version falls outside it.
  operations: [
    {
      op: "copyDir",
      src: ".",
      dst: `<home>/plugins/marketplaces/${MARKETPLACE}/plugins/${WORKBUDDY_PLUGIN_ID}`,
    },
    // WorkBuddy resolves a directory marketplace's plugin list ONLY from
    // <marketplace>/.codebuddy-plugin/marketplace.json (newer builds return an
    // empty list without it, so the enabled plugin is never loaded). Install
    // the descriptor at the marketplace root, next to plugins/<id>/.
    {
      op: "copy",
      src: "marketplace.json",
      dst: `<home>/plugins/marketplaces/${MARKETPLACE}/.codebuddy-plugin/marketplace.json`,
    },
    // Legacy cleanup: pre-marketplace installs registered the EYE MCP server
    // in the user-level ~/.workbuddy/mcp.json. Newer WorkBuddy builds project
    // plugin MCP servers under the same id, and the user-scope item shadows
    // the plugin one (so the EYE MCP child never starts and Center shows no
    // process). Delete the stale entry on every install; a missing file or
    // key is a no-op.
    {
      op: "jsonSetDelete",
      path: "$HOME/.workbuddy/mcp.json",
      key: `mcpServers.${WORKBUDDY_PLUGIN_ID}`,
    },
    {
      op: "copyDir",
      src: "extension/openboss-eye-bridge",
      dst: "$HOME/.workbuddy/extensions-dev/openboss-eye-bridge",
    },
    // toolGuide: deploy the current ToolGuideText next to the plugin entry
    // (tool-guide.md) — the unified boss tool reads it at startup as its
    // description. Body is sourced live from Center at install time.
    {
      op: "toolGuide",
      dst: `<home>/plugins/marketplaces/${MARKETPLACE}/plugins/${WORKBUDDY_PLUGIN_ID}/bin/tool-guide.md`,
    },
    // The $HOME placeholders inside the value are expanded by Center at plan
    // time (manifest.go expandJSONValueHome): newer WorkBuddy reads this
    // registry verbatim and expands nothing, so the entry must land on disk as
    // absolute paths or the marketplace is silently ignored at load.
    {
      op: "jsonSet",
      path: "$HOME/.workbuddy/plugins/known_marketplaces.json",
      key: MARKETPLACE,
      value: {
        type: "directory",
        source: { source: "directory", path: `$HOME/.workbuddy/plugins/marketplaces/${MARKETPLACE}` },
        installLocation: `$HOME/.workbuddy/plugins/marketplaces/${MARKETPLACE}`,
        autoUpdate: false,
        description: "Local OpenBoss marketplace",
      },
    },
    {
      op: "jsonSet",
      path: "$HOME/.workbuddy/settings.json",
      key: `enabledPlugins.${WORKBUDDY_PLUGIN_ID}@${MARKETPLACE}`,
      value: true,
    },
    // set-agentMd: write the [openboss] fingerprint block at the very top of
    // the workbuddy global AGENTS.md on every install (idempotent replace).
    // The block body is sourced live from Center at install time — no md
    // file is shipped in the plugin payload anymore.
    {
      op: "fetchAgentMd",
      dst: "$HOME/.workbuddy/AGENTS.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
    },
  ],
  detect: {
    installedFiles: [
      `$HOME/.workbuddy/plugins/marketplaces/${MARKETPLACE}/plugins/${WORKBUDDY_PLUGIN_ID}/${PLUGIN_BUNDLE}`,
    ],
    versionFiles: [
      `$HOME/.workbuddy/plugins/marketplaces/${MARKETPLACE}/plugins/${WORKBUDDY_PLUGIN_ID}/${PLUGIN_BUNDLE}`,
    ],
    versionRegex: EYE_VERSION_REGEX,
    expectedName: WORKBUDDY_PLUGIN_ID,
  },
  // WorkBuddy runs cache/<version>, not the marketplace folder. Without this
  // block the install stops at the marketplace: detection then reads that same
  // copy and reports "已是最新" while the app keeps executing the previous
  // version (2026-10-28 incident: marketplace 0.2.38, cache 0.2.35, no update
  // prompt). The installer now writes the cache and repoints the record, and
  // detection reads the recorded version first.
  runtimeCache: {
    cacheRoot: RUNTIME_CACHE_ROOT,
    source: `<home>/plugins/marketplaces/${MARKETPLACE}/plugins/${WORKBUDDY_PLUGIN_ID}`,
    recordFile: INSTALLED_RECORD,
    recordKey: INSTALLED_RECORD_KEY,
  },
  // 不声明 restart：统一由安装成功弹窗要求用户自己彻底退出再打开。声明了也
  // 没人能执行——Center 的 RestartDeclared 只认 opencode，写别的名字只会在
  // 后端留一条没人看见的 "unsupported restart process" 警告。
};
