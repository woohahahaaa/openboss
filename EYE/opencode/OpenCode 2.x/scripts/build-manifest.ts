// build-manifest.ts — composes and writes the static manifest.json of this
// version package. Run after a successful build so composeAndVerify can check
// that the plugin payload (`plugin/openboss-EYE.js`) actually exists.

import { writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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

// The agent field names the top-level package (EYE/opencode), not this
// version subfolder (whose name is only a display label).
const agentName = basename(dirname(packageRoot));
if (!agentMatchesDirectory(composed, agentName)) {
  throw new Error(
    `manifest agent ${JSON.stringify(composed.agent)} does not match package name ${JSON.stringify(agentName)}`,
  );
}

const outPath = join(packageRoot, "manifest.json");
writeFileSync(outPath, `${JSON.stringify(composed, null, 2)}\n`, "utf8");
console.log(`[build-manifest] wrote ${outPath} (agent=${composed.agent}, version=${composed.version})`);
