// Manifest composition tests: determinism, no-mutation of shared sources,
// override semantics, validation (composeAndVerify), and the installer's
// agent==dir rule.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentMatchesDirectory,
  composeAndVerify,
  composeManifest,
} from "./manifest/compose-manifest.ts";
import {
  baseManifestSource,
  opencodeManifestOverrides,
} from "./manifest/manifest-source.ts";

describe("composeManifest", () => {
  test("returns a NEW object and never mutates the shared base", () => {
    const base = JSON.parse(JSON.stringify(baseManifestSource));
    const frozen = deepFreeze(base);
    const overrides = JSON.parse(JSON.stringify(opencodeManifestOverrides));
    deepFreeze(overrides);

    const composed = composeManifest(frozen, overrides);
    expect(composed).not.toBe(frozen);
    expect(composed.detect).not.toBe(frozen.detect);
    expect(composed.operations).not.toBe(frozen.operations);
    // Base is untouched.
    expect(frozen.operations).toEqual([]);
    expect(frozen.detect.installedFiles).toEqual([]);
  });

  test("is deterministic: same inputs produce deep-equal output", () => {
    const a = composeManifest(baseManifestSource, opencodeManifestOverrides);
    const b = composeManifest(baseManifestSource, opencodeManifestOverrides);
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("overrides replace whole values (arrays are not concatenated)", () => {
    const composed = composeManifest(baseManifestSource, opencodeManifestOverrides);
    expect(composed.agent).toBe("opencode");
    expect(composed.operations).toHaveLength(1);
    expect(composed.operations[0]).toEqual({
      op: "copy",
      src: "openboss-EYE.js",
      dst: "<home>/plugins/openboss-EYE.js",
    });
    expect(composed.detect.expectedName).toBe("openboss-EYE.js");
    expect(composed.detect.versionRegex).toContain("EYE_VERSION");
  });

  test("composed arrays are detached from the sources", () => {
    const composed = composeManifest(baseManifestSource, opencodeManifestOverrides);
    composed.operations.push({ op: "remove", path: "/x" });
    composed.detect.installedFiles.push("/y");
    // Re-composing must not see the mutation.
    const again = composeManifest(baseManifestSource, opencodeManifestOverrides);
    expect(again.operations).toHaveLength(1);
    expect(again.detect.installedFiles).toHaveLength(3);
  });
});

describe("composeAndVerify", () => {
  function withPluginFile(): string {
    const dir = mkdtempSync(join(tmpdir(), "eye-manifest-"));
    mkdirSync(join(dir, "plugin"), { recursive: true });
    writeFileSync(join(dir, "plugin", "openboss-EYE.js"), 'const EYE_VERSION = "0.1.0";\n', "utf8");
    return dir;
  }

  test("passes when referenced payload files exist", () => {
    const dir = withPluginFile();
    const composed = composeAndVerify(
      baseManifestSource,
      { ...opencodeManifestOverrides, version: "0.1.0" },
      dir,
    );
    expect(composed.agent).toBe("opencode");
    expect(composed.version).toBe("0.1.0");
  });

  test("throws when a referenced copy source is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-manifest-missing-"));
    expect(() => composeAndVerify(baseManifestSource, opencodeManifestOverrides, dir)).toThrow(
      "copy source missing",
    );
  });

  test("throws when required fields are empty", () => {
    const dir = withPluginFile();
    const bad = { ...opencodeManifestOverrides, version: "" };
    expect(() => composeAndVerify(baseManifestSource, bad, dir)).toThrow("version is empty");
  });

  test("throws on an uncompilable versionRegex", () => {
    const dir = withPluginFile();
    const bad = {
      ...opencodeManifestOverrides,
      detect: { ...opencodeManifestOverrides.detect!, versionRegex: "(" },
    };
    expect(() => composeAndVerify(baseManifestSource, bad, dir)).toThrow("bad versionRegex");
  });
});

describe("agentMatchesDirectory", () => {
  test("agent must equal the directory base", () => {
    const composed = composeManifest(baseManifestSource, opencodeManifestOverrides);
    expect(composed.agent).toBe("opencode");
    expect(agentMatchesDirectory(composed, "opencode")).toBe(true);
    expect(agentMatchesDirectory(composed, "openclaw")).toBe(false);
  });
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}
