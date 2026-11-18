// Deterministic manifest composition (EYE/_Design Doc/Architecture.md §7).
//
//   base + overrides → NEW object (never mutates the shared sources),
//   deterministic (same inputs → deep-equal output), and validated by
//   composeAndVerify() — a small entry point a build script can call before
//   writing the static manifest.json.
//
// Merge rule: overrides are shallow — a present override key replaces the
// whole base value (arrays and objects are replaced, never deep-merged or
// concatenated). This keeps the result predictable.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
  DetectSpec,
  JsonValue,
  Manifest,
  ManifestOverrides,
  ManifestSource,
  Operation,
} from "./manifest-schema.js";

/** Compose base + overrides into a NEW, fully detached Manifest. The base is
 *  a source (possibly incomplete): the override determines every present
 *  field, and a required field that neither base nor override carries makes
 *  composition throw. */
export function composeManifest(base: ManifestSource, overrides: ManifestOverrides): Manifest {
  const detect: DetectSpec = {
    installedFiles: pickReq(
      overrides.detect?.installedFiles,
      base.detect?.installedFiles,
      (v) => [...v],
    ),
    versionFiles: pickReq(
      overrides.detect?.versionFiles,
      base.detect?.versionFiles,
      (v) => [...v],
    ),
    versionRegex: pickReq(overrides.detect?.versionRegex, base.detect?.versionRegex, (v) => v),
    expectedName: pickReq(overrides.detect?.expectedName, base.detect?.expectedName, (v) => v),
  };
  return {
    agent: pickReq(overrides.agent, base.agent, (v) => v),
    version: pickReq(overrides.version, base.version, (v) => v),
    pluginDir: pickReq(overrides.pluginDir, base.pluginDir, (v) => v),
    homeCandidates: pickOpt(overrides.homeCandidates, base.homeCandidates, (v) => [...v]),
    operations: pickReq(overrides.operations, base.operations, (v) => v.map(cloneOperation)),
    runtimeCache: pickOpt(overrides.runtimeCache, base.runtimeCache, (v) => ({ ...v })),
    detect,
    restart: pickOpt(overrides.restart, base.restart, (v) => ({ ...v })),
    restartHint: pickOpt(overrides.restartHint, base.restartHint, (v) => v),
  };
}

/**
 * Compose + verify: validates the composed manifest (required fields present,
 * versionRegex compiles, referenced payload files exist) and returns it. The
 * `manifestDir` is the directory that will hold manifest.json; referenced
 * files are checked as `<manifestDir>/<pluginDir>/<src>` for copy/copyDir
 * operations. Throws on any violation.
 */
export function composeAndVerify(
  base: Manifest,
  overrides: ManifestOverrides,
  manifestDir: string,
): Manifest {
  const composed = composeManifest(base, overrides);
  if (composed.agent === "") {
    throw new Error("compose: manifest agent is empty");
  }
  if (composed.version === "") {
    throw new Error("compose: manifest version is empty");
  }
  if (composed.pluginDir === "") {
    throw new Error("compose: manifest pluginDir is empty");
  }
  if (composed.operations.length === 0) {
    throw new Error("compose: manifest operations is empty");
  }
  if (composed.detect.expectedName === "") {
    throw new Error("compose: manifest detect.expectedName is empty");
  }
  if (composed.detect.installedFiles.length === 0) {
    throw new Error("compose: manifest detect.installedFiles is empty");
  }
  if (composed.detect.versionFiles.length === 0) {
    throw new Error("compose: manifest detect.versionFiles is empty");
  }
  try {
    // eslint-disable-next-line no-new
    new RegExp(composed.detect.versionRegex);
  } catch (err) {
    throw new Error(
      `compose: bad versionRegex ${JSON.stringify(composed.detect.versionRegex)}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const pluginRoot = resolve(manifestDir, composed.pluginDir);
  for (const op of composed.operations) {
    if ((op.op === "copy" || op.op === "copyDir" || op.op === "blockReplace") && op.src !== undefined && op.src !== "") {
      const srcAbs = resolve(pluginRoot, op.src);
      if (!existsSync(srcAbs)) {
        throw new Error(`compose: ${op.op} source missing: ${srcAbs}`);
      }
    }
  }
  return composed;
}

/** Verify a composed manifest against the installer's agent==dir rule. */
export function agentMatchesDirectory(manifest: Manifest, directoryName: string): boolean {
  return manifest.agent === directoryName;
}

// ---------------------------------------------------------------------------

/** Override when present, else base — required fields (result never
 *  undefined; a missing value in both base and override is a composition
 *  error). */
function pickReq<T>(override: T | undefined, base: T | undefined, clone: (v: T) => T): T {
  const v = override !== undefined ? override : base;
  if (v === undefined) {
    throw new Error("compose: required manifest field missing in base and overrides");
  }
  return clone(v);
}

/** Override when present, else base — optional fields (result may be undefined). */
function pickOpt<T>(override: T | undefined, base: T | undefined, clone: (v: T) => T): T | undefined {
  if (override !== undefined) return clone(override);
  if (base !== undefined) return clone(base);
  return undefined;
}

function cloneOperation(op: Operation): Operation {
  return { ...op, value: op.value === undefined ? undefined : cloneJson(op.value) };
}

function cloneJson(v: unknown): JsonValue {
  if (Array.isArray(v)) return v.map(cloneJson);
  if (v !== null && typeof v === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, val] of Object.entries(v)) out[k] = cloneJson(val);
    return out;
  }
  return v as JsonValue;
}
