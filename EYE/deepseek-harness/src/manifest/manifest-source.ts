// DeepSeek Harness (dsh) host manifest sources (EYE/_Design Doc/Architecture.md §7).
// HOST file — not synced from _source. Shared manifest defaults live in
// EYE/_source/manifest/manifest-source.ts (plugincheck enforces that
// version/pluginDir stay equal); everything dsh-specific (home candidates,
// install operations, detection rules) is defined here. Composing base +
// overrides produces the static installer manifest.json; no TypeScript runs
// at install time.
//
// Install layout (chosen because Center's installer can only copy files and
// edit config text — it can never run commands, so `dsh plugin add` is not an
// option):
//
//   $HOME/.dsh/eye/dsh-openboss-eye/index.js   — the self-contained bundle
//   $HOME/.dsh/eye/dsh-openboss-eye/tool-guide.md
//   $HOME/.dsh/AGENTS.md                       — [openboss] prompt block
//   $HOME/.dsh/cordis.patch.yml                — appended `insert` row that
//                                                mounts the bundle by
//                                                absolute path in every
//                                                profile (the home patch is
//                                                runtime layer 3).
//
// DeepSeek Harness resolves its home from $DSH_HOME or ~/.dsh; Center's
// path expander understands only $HOME, so this manifest pins ~/.dsh (the
// default). A deployment that overrides DSH_HOME must install manually.

import type { ManifestSource } from "./manifest-schema.js";
import { EYE_VERSION } from "../version.js";

/** dsh home candidates, in install priority order. */
const DSH_HOME_CANDIDATES = [
  "$HOME/.dsh",
] as const;

/** Expected plugin directory name (detect.expectedName, and the install
 *  target dir under <home>/eye/). */
const DSH_PLUGIN_NAME = "dsh-openboss-eye";

/** Installed bundle path used by detect.installedFiles/versionFiles. */
const DSH_BUNDLE_PATH = `$HOME/.dsh/eye/${DSH_PLUGIN_NAME}/index.js`;

/** Regex extracting EYE_VERSION from the installed bundle. */
const EYE_VERSION_REGEX = 'EYE_VERSION\\s*=\\s*"([^"]+)"';

/** dsh view of the shared defaults: the shared fields (version, pluginDir)
 *  plus the dsh home candidates. */
export const baseManifestSource: ManifestSource = {
  version: EYE_VERSION,
  pluginDir: "plugin",
  homeCandidates: [...DSH_HOME_CANDIDATES],
};

/** dsh-specific overrides. Fixed export name `agentManifestOverrides` (every
 *  agent package ships it; plugincheck depends on the name). Compose with
 *  baseManifestSource via compose-manifest.ts; the result must validate and
 *  reference real payload files. */
export const agentManifestOverrides: ManifestSource = {
  agent: "deepseek-harness",
  restartHint: "DeepSeek Harness",
  operations: [
    // The whole plugin/ payload (the self-contained index.js) is copied under
    // the dsh home where the home patch row points at it.
    {
      op: "copyDir",
      src: ".",
      dst: `<home>/eye/${DSH_PLUGIN_NAME}/`,
    },
    // toolGuide: deploy the current ToolGuideText next to the plugin entry
    // (tool-guide.md) — the unified boss tool reads it at startup as its
    // description. Body is sourced live from Center at install time.
    {
      op: "toolGuide",
      dst: `<home>/eye/${DSH_PLUGIN_NAME}/tool-guide.md`,
    },
    // Mount the plugin in every profile: append one `insert` row to the
    // home-level cordis.patch.yml (runtime layer 3). The marker keeps
    // reinstall idempotent; the absolute module path is expanded from
    // <home> at plan time because the dsh loader resolves row names against
    // the profile directory, not the patch file.
    {
      op: "append",
      path: "$HOME/.dsh/cordis.patch.yml",
      marker: "# [openboss]:start",
      content: [
        "# [openboss]:start",
        "- insert:",
        "    - id: openboss-eye",
        `      name: '<home>/eye/${DSH_PLUGIN_NAME}/index.js'`,
        "# [openboss]:end",
      ].join("\n"),
    },
    // set-agentMd: write the [openboss] fingerprint block at the very top of
    // the dsh global AGENTS.md ($DSH_HOME/AGENTS.md) on every install
    // (idempotent replace). The block body is sourced live from Center at
    // install time — no md file is shipped in the plugin payload anymore.
    {
      op: "fetchAgentMd",
      dst: "$HOME/.dsh/AGENTS.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
    },
  ],
  detect: {
    installedFiles: [DSH_BUNDLE_PATH],
    versionFiles: [DSH_BUNDLE_PATH],
    versionRegex: EYE_VERSION_REGEX,
    expectedName: DSH_PLUGIN_NAME,
  },
  // No restart: dsh picks the home patch up on its next boot (and its config
  // HMR usually applies the row live). Center has no dsh process operator.
};
