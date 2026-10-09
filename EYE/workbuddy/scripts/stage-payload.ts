// stage-payload.ts — copies the static WorkBuddy plugin payload files from
// payload/ into the build output plugin/ directory (alongside the bundled
// bin/openboss-EYE.js produced by the build step). The installed WorkBuddy
// plugin needs these three files at its root so the host can discover the
// plugin (.codebuddy-plugin/), start the MCP stdio child (.mcp.json) and
// register lifecycle hooks (hooks/). plugin/ is the generated install payload
// — its sources of truth are src/ (bundled entry) and payload/ (static files).

import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EYE_VERSION } from "../src/version.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const payload = join(packageRoot, "payload");
const plugin = join(packageRoot, "plugin");
const extension = join(packageRoot, "extension");

const STATIC_FILES = [".codebuddy-plugin", ".mcp.json", "hooks"] as const;

mkdirSync(join(plugin, "bin"), { recursive: true });
for (const rel of STATIC_FILES) {
    // Re-stage from the canonical payload sources so a stale plugin/ can never
    // drift from them after a rebuild.
    rmSync(join(plugin, rel), { recursive: true, force: true });
    cpSync(join(payload, rel), join(plugin, rel), { recursive: true });
}

rmSync(join(plugin, "extension"), { recursive: true, force: true });
cpSync(extension, join(plugin, "extension"), { recursive: true });

// Bun's --banner "#!/usr/bin/env node" sets the shebang but the file's
// permission bits stay at whatever cpSync copied — usually 0o644 from the
// source. WorkBuddy's MCP/hook launchers execute the bundle directly with
// /bin/zsh (or node if configured), so the executable bit must be on. Without
// it the host surfaces "permission denied" and the spawn dies before the
// plugin can connect. Idempotent: re-applies after every rebuild.
const binPath = join(plugin, "bin", "openboss-EYE.js");
try {
    chmodSync(binPath, 0o755);
    console.log(`[stage-payload] chmod 755 ${binPath}`);
} catch (err) {
    console.log(`[stage-payload] chmod failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
}

console.log(`[stage-payload] staged ${STATIC_FILES.join(", ")} and extension into plugin/`);

// WorkBuddy materializes a local plugin into plugins/cache/<marketplace>/<name>/
// <version> and caches by the plugin.json version: a constant version would pin
// every future payload update to the first cache copy. Keep the plugin identity
// version pinned to the EYE release version.
const pluginManifestPath = join(plugin, ".codebuddy-plugin", "plugin.json");
const pluginManifest = JSON.parse(readFileSync(pluginManifestPath, "utf8")) as {
    name: string;
    description?: string;
    version: string;
};
pluginManifest.version = EYE_VERSION;
writeFileSync(pluginManifestPath, `${JSON.stringify(pluginManifest, null, 2)}\n`);

// The marketplace descriptor is not a plugin file: the installer copies it up
// to the openboss-local marketplace root (.codebuddy-plugin/marketplace.json).
// Newer WorkBuddy builds resolve a directory marketplace's plugins ONLY from
// that manifest (an empty list makes the enabled plugin "not found in
// marketplace"), so derive it from the same plugin identity here.
const marketplace = {
    name: "openboss-local",
    description: "Local OpenBoss marketplace",
    owner: { name: "OpenBoss", url: "https://openboss.local" },
    plugins: [
        {
            name: pluginManifest.name,
            description: pluginManifest.description,
            source: "./plugins/openboss-EYE",
            version: pluginManifest.version,
        },
    ],
};
writeFileSync(join(plugin, "marketplace.json"), `${JSON.stringify(marketplace, null, 2)}\n`);
console.log(`[stage-payload] marketplace descriptor written (openboss-EYE v${pluginManifest.version})`);
