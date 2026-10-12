// EYE version constant — the single source of truth for the plugin version.
//
// The build bundles this file, so the emitted `plugin/scripts/openboss-EYE.js`
// always contains the literal `EYE_VERSION = "x.y.z"`, which the installer's
// detect.versionRegex extracts (see manifest-source.ts). manifest.json and the
// Claude plugin .claude-plugin/plugin.json are generated from this same
// constant (scripts/build-manifest.ts + scripts/emit-plugin-files.ts) so the
// three can never drift apart.

export const EYE_VERSION = "0.2.2";
