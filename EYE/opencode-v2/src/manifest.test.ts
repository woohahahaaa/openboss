// Manifest composition tests: determinism, no-mutation of shared sources,
// override semantics, validation (composeAndVerify), and the installer's
// agent==dir rule.

import { EYE_VERSION } from "./version.ts";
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
  agentManifestOverrides,
} from "./manifest/manifest-source.ts";

describe("composeManifest", () => {
  test("returns a NEW object and never mutates the shared base", () => {
    // The base is a ManifestSource: fields it does not carry (agent,
    // operations, detect) come from the overrides; fields it does carry must
    // never be mutated by composition.
    const frozen = deepFreeze(JSON.parse(JSON.stringify(baseManifestSource)));
    const overrides = JSON.parse(JSON.stringify(agentManifestOverrides));
    deepFreeze(overrides);

    const composed = composeManifest(frozen, overrides);
    expect(composed).not.toBe(frozen);
    expect(composed.detect).not.toBe(frozen.detect);
    expect(composed.operations).not.toBe(frozen.operations);
    expect(composed.operations).not.toBe(overrides.operations);
    // Base is untouched.
    expect(frozen.homeCandidates).toEqual(baseManifestSource.homeCandidates);
    expect(frozen.version).toBe(baseManifestSource.version);
  });

  test("is deterministic: same inputs produce deep-equal output", () => {
    const a = composeManifest(baseManifestSource, agentManifestOverrides);
    const b = composeManifest(baseManifestSource, agentManifestOverrides);
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("overrides replace whole values (arrays are not concatenated)", () => {
    const composed = composeManifest(baseManifestSource, agentManifestOverrides);
    expect(composed.agent).toBe("opencode-v2");
    expect(composed.operations).toHaveLength(3);
    expect(composed.operations[0]).toEqual({
      op: "copy",
      src: "openboss-EYE.js",
      dst: "<home>/plugins/openboss-EYE.js",
    });
    expect(composed.operations[1]).toEqual({
      op: "toolGuide",
      dst: "<home>/plugins/tool-guide.md",
    });
    expect(composed.operations[2]).toEqual({
      op: "fetchAgentMd",
      dst: "<home>/AGENTS.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
    });
    expect(composed.detect.expectedName).toBe("openboss-EYE.js");
    expect(composed.detect.versionRegex).toContain("EYE_VERSION");
  });

  test("composed arrays are detached from the sources", () => {
    const composed = composeManifest(baseManifestSource, agentManifestOverrides);
    composed.operations.push({ op: "remove", path: "/x" });
    composed.detect.installedFiles.push("/y");
    // Re-composing must not see the mutation.
    const again = composeManifest(baseManifestSource, agentManifestOverrides);
    expect(again.operations).toHaveLength(3);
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
      { ...agentManifestOverrides, version: EYE_VERSION },
      dir,
    );
    expect(composed.agent).toBe("opencode-v2");
    expect(composed.version).toBe(EYE_VERSION);
  });

  test("throws when a referenced copy source is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-manifest-missing-"));
    expect(() => composeAndVerify(baseManifestSource, agentManifestOverrides, dir)).toThrow(
      "copy source missing",
    );
  });

  test("throws when required fields are empty", () => {
    const dir = withPluginFile();
    const bad = { ...agentManifestOverrides, version: "" };
    expect(() => composeAndVerify(baseManifestSource, bad, dir)).toThrow("version is empty");
  });

  test("throws on an uncompilable versionRegex", () => {
    const dir = withPluginFile();
    const bad = {
      ...agentManifestOverrides,
      detect: { ...agentManifestOverrides.detect!, versionRegex: "(" },
    };
    expect(() => composeAndVerify(baseManifestSource, bad, dir)).toThrow("bad versionRegex");
  });
});

describe("agentMatchesDirectory", () => {
  test("agent must equal the directory base", () => {
    const composed = composeManifest(baseManifestSource, agentManifestOverrides);
    expect(composed.agent).toBe("opencode-v2");
    expect(agentMatchesDirectory(composed, "opencode-v2")).toBe(true);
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
