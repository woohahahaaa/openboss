// Synchronizes the version from each bridge's source BRIDGE_VERSION constant
// into all metadata files (manifest.json, package.json, openclaw.plugin.json).
// The source constant is the single source of truth; everything else is derived.
//
// Usage:
//   node sync-version.mjs            # sync both agents
//   node sync-version.mjs opencode   # sync one agent
//   node sync-version.mjs openclaw
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));

const arg = process.argv[2];
const agents = arg && arg !== "all" ? [arg] : ["opencode", "openclaw", "chatgpt"];

for (const agent of agents) {
  const agentDir = join(root, agent);

  // 1. Read BRIDGE_VERSION from source — the single source of truth.
  const srcPath = join(agentDir, "src", "index.ts");
  const src = readFileSync(srcPath, "utf8");
  const match = src.match(/BRIDGE_VERSION\s*=\s*"([^"]+)"/);
  if (!match) {
    throw new Error(`sync-version: BRIDGE_VERSION not found in ${srcPath}`);
  }
  const version = match[1];

  // 2. Collect metadata files that carry a version field.
  const targets = [
    join(agentDir, "manifest.json"),
    join(agentDir, "package.json"),
  ];
  if (agent === "openclaw") {
    targets.push(
      join(agentDir, "plugin", "openclaw.plugin.json"),
      join(agentDir, "plugin", "package.json"),
    );
  }

  // 3. Update each file whose version differs.
  let changed = 0;
  for (const target of targets) {
    const data = JSON.parse(readFileSync(target, "utf8"));
    if (data.version === version) continue;
    data.version = version;
    writeFileSync(target, JSON.stringify(data, null, 2) + "\n");
    console.log(`sync-version: ${agent} ${target.split("/").slice(-2).join("/")} → ${version}`);
    changed++;
  }
  if (changed === 0) {
    console.log(`sync-version: ${agent} already at ${version}`);
  }
}
