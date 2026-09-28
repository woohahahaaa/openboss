// EYE version constant — the single source of truth for the plugin version.
//
// The build bundles this file, so the emitted `plugin/bin/openboss-EYE.js`
// always contains the literal `EYE_VERSION = "x.y.z"`, which the installer's
// detect.versionRegex extracts (see EYE/_source/manifest/manifest-source.ts).
// manifest.json is generated from this same constant (scripts/build-manifest.ts)
// so the two can never drift apart.

export const EYE_VERSION = "0.1.18.dev";
