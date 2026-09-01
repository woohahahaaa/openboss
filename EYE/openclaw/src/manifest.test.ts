// Manifest composition tests for the OpenClaw host: determinism, no-mutation
// of shared sources, override semantics, validation (composeAndVerify), and
// the installer's agent==dir rule. Mirrors EYE/opencode/src/manifest.test.ts.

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
    expect(composed.agent).toBe("openclaw");
    expect(composed.pluginDir).toBe("plugin");
    expect(composed.homeCandidates).toEqual(["$HOME/.openclaw/extensions"]);
    expect(composed.operations).toHaveLength(4);
    expect(composed.operations[3]).toEqual({
      op: "fetchAgentMd",
      dst: "$HOME/.openclaw/AGENTS.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
    });
    expect(composed.operations[1]).toEqual({
      op: "toolGuide",
      dst: "<home>/openclaw-eye/dist/tool-guide.md",
    });
    expect(composed.operations[0]).toEqual({
      op: "copyDir",
      src: ".",
      dst: "<home>/openclaw-eye/",
    });
    expect(composed.operations[2]).toMatchObject({
      op: "jsonSet",
      path: "$HOME/.openclaw/openclaw.json",
      key: "plugins.entries.openclaw-eye",
    });
    expect(composed.detect.expectedName).toBe("openclaw-eye");
    expect(composed.detect.installedFiles).toEqual([
      "$HOME/.openclaw/extensions/openclaw-eye/dist/index.js",
    ]);
    expect(composed.detect.versionRegex).toContain("EYE_VERSION");
    expect(composed.restart).toEqual({ process: "openclaw" });
  });

  test("composed arrays are detached from the sources", () => {
    const composed = composeManifest(baseManifestSource, agentManifestOverrides);
    composed.operations.push({ op: "remove", path: "/x" });
    composed.detect.installedFiles.push("/y");
    // Re-composing must not see the mutation.
    const again = composeManifest(baseManifestSource, agentManifestOverrides);
    expect(again.operations).toHaveLength(4);
    expect(again.detect.installedFiles).toHaveLength(1);
  });
});

describe("composeAndVerify", () => {
  function withPluginPayload(): string {
    const dir = mkdtempSync(join(tmpdir(), "eye-openclaw-manifest-"));
    // copyDir src "." — the plugin payload directory must exist to verify.
    const payload = join(dir, "plugin");
    mkdirSync(join(payload, "dist"), { recursive: true });
    writeFileSync(join(payload, "openclaw.plugin.json"), '{ "id": "openclaw-eye" }\n', "utf8");
    writeFileSync(join(payload, "dist", "index.js"), 'const EYE_VERSION = "0.1.0";\n', "utf8");
    return dir;
  }

  test("passes when referenced payload files exist and version pins from EYE_VERSION", () => {
    const dir = withPluginPayload();
    const composed = composeAndVerify(
      baseManifestSource,
      { ...agentManifestOverrides, version: EYE_VERSION },
      dir,
    );
    expect(composed.agent).toBe("openclaw");
    expect(composed.version).toBe(EYE_VERSION);
  });

  test("throws when the plugin payload directory is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-openclaw-manifest-missing-"));
    expect(() => composeAndVerify(baseManifestSource, agentManifestOverrides, dir)).toThrow(
      "copyDir source missing",
    );
  });

  test("throws when required fields are empty", () => {
    const dir = withPluginPayload();
    const bad = { ...agentManifestOverrides, version: "" };
    expect(() => composeAndVerify(baseManifestSource, bad, dir)).toThrow("version is empty");
  });

  test("throws on an uncompilable versionRegex", () => {
    const dir = withPluginPayload();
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
    expect(composed.agent).toBe("openclaw");
    expect(agentMatchesDirectory(composed, "openclaw")).toBe(true);
    expect(agentMatchesDirectory(composed, "opencode")).toBe(false);
  });
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}