// Manifest composition tests: determinism, no-mutation of shared sources,
// override semantics, validation (composeAndVerify), and the installer's
// agent==dir rule. Mirrors EYE/opencode/src/manifest.test.ts with the
// WorkBuddy host overrides (copyDir payload + two jsonSet ops).

import { EYE_VERSION } from "./version.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
    expect(composed.agent).toBe("workbuddy");
    expect(composed.operations).toHaveLength(7);
    expect(composed.operations[6]).toEqual({
      op: "fetchAgentMd",
      dst: "$HOME/.workbuddy/AGENTS.md",
      startMarker: "<!-- [openboss]:start",
      endMarker: "<!-- [openboss]:end",
    });
    expect(composed.operations[0]).toEqual({
      op: "copyDir",
      src: ".",
      dst: "<home>/plugins/marketplaces/openboss-local/plugins/openboss-EYE",
    });
    expect(composed.operations[1]).toEqual({
      op: "copy",
      src: "marketplace.json",
      dst: "<home>/plugins/marketplaces/openboss-local/.codebuddy-plugin/marketplace.json",
    });
    expect(composed.operations[2]).toEqual({
      op: "copyDir",
      src: "extension/openboss-eye-bridge",
      dst: "$HOME/.workbuddy/extensions-dev/openboss-eye-bridge",
    });
    expect(composed.operations[3]).toEqual({
      op: "toolGuide",
      dst: "<home>/plugins/marketplaces/openboss-local/plugins/openboss-EYE/bin/tool-guide.md",
    });
    expect(composed.operations[4].op).toBe("jsonSet");
    expect(composed.operations[4].key).toBe("openboss-local");
    expect(composed.operations[5].key).toBe("enabledPlugins.openboss-EYE@openboss-local");
    expect(composed.detect.expectedName).toBe("openboss-EYE");
    expect(composed.detect.versionRegex).toContain("EYE_VERSION");
    expect(composed.restart).toEqual({ process: "workbuddy" });
  });

  test("composed arrays are detached from the sources", () => {
    const composed = composeManifest(baseManifestSource, agentManifestOverrides);
    composed.operations.push({ op: "remove", path: "/x" });
    composed.detect.installedFiles.push("/y");
    const again = composeManifest(baseManifestSource, agentManifestOverrides);
    expect(again.operations).toHaveLength(7);
    expect(again.detect.installedFiles).toHaveLength(1);
  });
});

describe("composeAndVerify", () => {
  function withPluginDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "eye-workbuddy-manifest-"));
    // copyDir src "." resolves to <dir>/plugin — the bundled payload dir.
    mkdirSync(join(dir, "plugin", "bin"), { recursive: true });
    writeFileSync(join(dir, "plugin", "bin", "openboss-EYE.js"), 'const EYE_VERSION = "0.1.0";\n', "utf8");
    // The resident GUI-bridge extension is part of the payload copyDir.
    mkdirSync(join(dir, "plugin", "extension", "openboss-eye-bridge", "server"), { recursive: true });
    writeFileSync(join(dir, "plugin", "extension", "openboss-eye-bridge", "server", "index.cjs"), "// bridge\n", "utf8");
    // The marketplace descriptor is copied up to the marketplace root.
    writeFileSync(join(dir, "plugin", "marketplace.json"), "{}\n", "utf8");
    return dir;
  }

  test("passes when referenced payload files exist", () => {
    const dir = withPluginDir();
    const composed = composeAndVerify(
      baseManifestSource,
      { ...agentManifestOverrides, version: EYE_VERSION },
      dir,
    );
    expect(composed.agent).toBe("workbuddy");
    expect(composed.version).toBe(EYE_VERSION);
  });

  test("throws when the plugin payload directory is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "eye-workbuddy-missing-"));
    expect(() => composeAndVerify(baseManifestSource, agentManifestOverrides, dir)).toThrow(
      "copyDir source missing",
    );
  });

  test("throws when required fields are empty", () => {
    const dir = withPluginDir();
    const bad = { ...agentManifestOverrides, version: "" };
    expect(() => composeAndVerify(baseManifestSource, bad, dir)).toThrow("version is empty");
  });

  test("throws on an uncompilable versionRegex", () => {
    const dir = withPluginDir();
    const bad = {
      ...agentManifestOverrides,
      detect: { ...agentManifestOverrides.detect!, versionRegex: "(" },
    };
    expect(() => composeAndVerify(baseManifestSource, bad, dir)).toThrow("bad versionRegex");
  });
});

describe("marketplace descriptor", () => {
  const packageRoot = fileURLToPath(new URL("..", import.meta.url));
  const read = (rel: string): { name: string; version: string; source: string; plugins: { name: string; version: string; source: string }[] } =>
    JSON.parse(readFileSync(join(packageRoot, rel), "utf8"));

  test("matches the plugin manifest identity", () => {
    const plugin = JSON.parse(readFileSync(join(packageRoot, "payload", ".codebuddy-plugin", "plugin.json"), "utf8"));
    const market = read("payload/marketplace.json");
    expect(market.name).toBe("openboss-local");
    expect(market.plugins).toHaveLength(1);
    expect(market.plugins[0].name).toBe(plugin.name);
    expect(market.plugins[0].version).toBe(plugin.version);
    expect(market.plugins[0].source).toBe("./plugins/openboss-EYE");
  });

  test("staged payload copy matches the source descriptor", () => {
    expect(read("plugin/marketplace.json")).toEqual(read("payload/marketplace.json"));
  });
});

describe("agentMatchesDirectory", () => {
  test("agent must equal the directory base", () => {
    const composed = composeManifest(baseManifestSource, agentManifestOverrides);
    expect(composed.agent).toBe("workbuddy");
    expect(agentMatchesDirectory(composed, "workbuddy")).toBe(true);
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