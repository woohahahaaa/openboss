// build-manifest.ts — composes and writes the static EYE/chatgpt/manifest.json
// from the canonical manifest sources (EYE/_Design Doc/Architecture.md §7). Run after a
// successful build so composeAndVerify can check that the plugin payload
// files referenced by the install operations actually exist under plugin/.

import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { composeAndVerify, agentMatchesDirectory } from "../src/manifest/compose-manifest.js";
import {
  baseManifestSource,
  agentManifestOverrides,
} from "../src/manifest/manifest-source.js";
import type { ManifestOverrides } from "../src/manifest/manifest-schema.js";
import { EYE_VERSION } from "../src/version.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

// The manifest version is pinned to the bundle's EYE_VERSION constant so the
// two can never drift apart.
const overrides: ManifestOverrides = {
  ...agentManifestOverrides,
  version: EYE_VERSION,
};

const composed = composeAndVerify(baseManifestSource, overrides, packageRoot);

if (!agentMatchesDirectory(composed, basename(packageRoot))) {
  throw new Error(
    `manifest agent ${JSON.stringify(composed.agent)} does not match directory base ${JSON.stringify(basename(packageRoot))}`,
  );
}

const outPath = join(packageRoot, "manifest.json");
writeFileSync(outPath, `${JSON.stringify(composed, null, 2)}\n`, "utf8");
console.log(`[build-manifest] wrote ${outPath} (agent=${composed.agent}, version=${composed.version})`);
