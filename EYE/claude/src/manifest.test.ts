// Manifest composition tests for the claude host sources: determinism,
// no-mutation of shared sources, override semantics, validation
// (composeAndVerify against the real payload layout), and the installer's
// agent==dir rule.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
import { EYE_VERSION } from "./version.ts";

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

  test("composes the claude overrides with the shared base", () => {
    const composed = composeManifest(baseManifestSource, agentManifestOverrides);
    expect(composed.agent).toBe("claude");
    expect(composed.version).toBe(EYE_VERSION);
    expect(composed.pluginDir).toBe("plugin");
    // No <home> placeholder is needed: the install target is a fixed path
    // under ~/.claude.
    expect(composed.homeCandidates).toBeUndefined();
    expect(composed.operations).toHaveLength(6);
    expect(composed.operations[0]).toEqual({
      op: "copyDir",
      src: ".",
      dst: "$HOME/.claude/openboss-marketplace/openboss-eye",
    });
    expect(composed.operations[1]).toEqual({
      op: "toolGuide",
      dst: "$HOME/.claude/openboss-marketplace/openboss-eye/scripts/tool-guide.md",
    });
    expect(composed.operations[2]).toEqual({
      op: "copy",
      src: "marketplace.json",
      dst: "$HOME/.claude/openboss-marketplace/.claude-plugin/marketplace.json",
    });
    expect(composed.operations[3]).toEqual({
      op: "jsonSet",
      path: "$HOME/.claude/settings.json",
      key: "extraKnownMarketplaces.openboss-local",
      value: {
        source: {
          source: "directory",
          path: "$HOME/.claude/openboss-marketplace",
        },
      },
    });
    expect(composed.operations[4]).toEqual({
      op: "jsonSet",
      path: "$HOME/.claude/settings.json",
      key: "enabledPlugins.openboss-eye@openboss-local",
      value: true,
    });
    expect(composed.operations[5]).toEqual({
      op: "fetchAgentMd",
      dst: "$HOME/.claude/CLAUDE.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
    });
    expect(composed.detect.expectedName).toBe("openboss-eye");
    expect(composed.detect.versionRegex).toContain("EYE_VERSION");
    // Every copy/copyDir source lives under plugin/ (checked by composeAndVerify).
    expect(composed.restart).toBeUndefined();
  });

  test("composed arrays are detached from the sources", () => {
    const composed = composeManifest(baseManifestSource, agentManifestOverrides);
    composed.operations.push({ op: "remove", path: "/x" });
    composed.detect.installedFiles.push("/y");
    // Re-composing must not see the mutation.
    const again = composeManifest(baseManifestSource, agentManifestOverrides);
    expect(again.operations).toHaveLength(6);
    expect(again.detect.installedFiles).toHaveLength(1);
  });
});

describe("composeAndVerify", () => {
  /** Build a minimal plugin/ payload skeleton mirroring the build output so
   *  the operation sources resolve exactly like they do after a real build. */
  function withPayload(): string {
    const dir = mkdtempSync(join(tmpdir(), "eye-manifest-"));
    mkdirSync(join(dir, "plugin", ".claude-plugin"), { recursive: true });
    mkdirSync(join(dir, "plugin", "commands"), { recursive: true });
    mkdirSync(join(dir, "plugin", "hooks"), { recursive: true });
    mkdirSync(join(dir, "plugin", "skills"), { recursive: true });
    mkdirSync(join(dir, "plugin", "scripts"), { recursive: true });
    writeFileSync(join(dir, "plugin", ".claude-plugin", "plugin.json"), '{"name":"openboss-eye","version":"0.1.0"}\n', "utf8");
    writeFileSync(join(dir, "plugin", "hooks", "hooks.json"), "{}\n", "utf8");
    writeFileSync(join(dir, "plugin", ".mcp.json"), "{}\n", "utf8");
    writeFileSync(join(dir, "plugin", "marketplace.json"), "{}\n", "utf8");
    writeFileSync(join(dir, "plugin", "scripts", "openboss-EYE.js"), 'const EYE_VERSION = "0.1.0";\n', "utf8");
    return dir;
  }

  test("passes when all referenced payload files exist", () => {
    const dir = withPayload();
    const composed = composeAndVerify(
      baseManifestSource,
      { ...agentManifestOverrides, version: EYE_VERSION },
      dir,
    );
    expect(composed.agent).toBe("claude");
    expect(composed.version).toBe(EYE_VERSION);
  });

  test("throws when a referenced copy source is missing", () => {
    const dir = withPayload();
    const bad = {
      ...agentManifestOverrides,
      operations: [{ op: "copy", src: "does-not-exist.json", dst: "<home>/x.json" }],
    };
    expect(() => composeAndVerify(baseManifestSource, bad, dir)).toThrow(
      "copy source missing",
    );
  });

  test("throws when required fields are empty", () => {
    const dir = withPayload();
    const bad = { ...agentManifestOverrides, version: "" };
    expect(() => composeAndVerify(baseManifestSource, bad, dir)).toThrow("version is empty");
  });

  test("throws on an uncompilable versionRegex", () => {
    const dir = withPayload();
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
    expect(composed.agent).toBe("claude");
    expect(agentMatchesDirectory(composed, "claude")).toBe(true);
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
