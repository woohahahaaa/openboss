// publish-plugin.ts — assembles the OpenClaw installable plugin payload under
// plugin/ (EYE/Architecture.md §8: OpenClaw loads a built JS plugin package).
//
//   plugin/
//     package.json           — the plugin package manifest (OpenClaw plugin
//                              metadata lives in "openclaw").
//     openclaw.plugin.json   — static plugin descriptor (id must stay
//                              "openclaw-bridge" so the old openclaw.json
//                              plugins.entries.openclaw-bridge install slot
//                              keeps working during migration).
//     dist/index.js          — the bundled entry produced by `bun build`.
//
// Run after the `bun build` step: this script only writes the two static
// descriptor files and verifies the bundle exists. Nothing here is executed at
// install time (manifest.json drives the install; the payload is copied as-is).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EYE_VERSION } from "../src/version.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const pluginDir = join(packageRoot, "plugin");

const entryPath = join(pluginDir, "dist", "index.js");
if (!existsSync(entryPath)) {
  throw new Error(
    "[publish-plugin] bundled entry missing — run `bun build` (or the bun build step) before this script",
  );
}

mkdirSync(pluginDir, { recursive: true });

const PLUGIN_ID = "openclaw-bridge";
// Version pinned from the bundle's EYE_VERSION constant (src/version.ts): the
// payload descriptors, the installer manifest (build-manifest.ts) and the
// bundled literal can never drift apart.
const PLUGIN_VERSION = EYE_VERSION;

const pluginPackageJson = {
  name: "@openboss/eye-openclaw",
  version: PLUGIN_VERSION,
  description: "OpenClaw EYE plugin for OpenBoss central watchdog",
  type: "module",
  main: "dist/index.js",
  peerDependencies: {
    openclaw: ">=2026.3.24-beta.2",
  },
  openclaw: {
    extensions: ["./dist/index.js"],
    compat: {
      pluginApi: ">=2026.3.24-beta.2",
      minGatewayVersion: "2026.3.24-beta.2",
    },
  },
};

const pluginDescriptor = {
  id: PLUGIN_ID,
  name: "OpenBoss Bridge",
  description:
    "Connects OpenBoss Central to OpenClaw: reports session activity, " +
    "injects quiet-session reminders, and aborts stale agent runs.",
  version: PLUGIN_VERSION,
  activation: {
    onStartup: true,
  },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  contracts: {
    tools: ["boss", "boss_pause"],
  },
};

writeFileSync(join(pluginDir, "package.json"), `${JSON.stringify(pluginPackageJson, null, 2)}\n`, "utf8");
// The plugin descriptor also lives at the package ROOT (plugin/openclaw.plugin.json
// is the install payload copy; the root copy mirrors bridge/openclaw so
// `openclaw plugins validate --entry ./plugin/dist/index.js` and
// `openclaw plugins build --root ./plugin --entry ./dist/index.js` agree on the
// same plugin identity from the package root).
writeFileSync(join(packageRoot, "openclaw.plugin.json"), `${JSON.stringify(pluginDescriptor, null, 2)}\n`, "utf8");
console.log(`[publish-plugin] wrote plugin/package.json + plugin/openclaw.plugin.json + openclaw.plugin.json (id=${PLUGIN_ID}, version=${PLUGIN_VERSION})`);