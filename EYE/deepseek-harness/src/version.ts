// Bundle version constant: detect.versionRegex reads this literal out of the
// installed plugin/index.js, so it must stay a plain `EYE_VERSION = "x.y.z"`
// string. The x.y part is shared (EYE/_source/manifest/manifest-source.ts
// EYE_MAJOR_MINOR); this agent owns only the patch digit z.
export const EYE_VERSION = "0.2.2";
