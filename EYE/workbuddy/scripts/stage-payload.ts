// stage-payload.ts — copies the static WorkBuddy plugin payload files from
// payload/ into the build output plugin/ directory (alongside the bundled
// bin/openboss-EYE.js produced by the build step). The installed WorkBuddy
// plugin needs these three files at its root so the host can discover the
// plugin (.codebuddy-plugin/), start the MCP stdio child (.mcp.json) and
// register lifecycle hooks (hooks/). plugin/ is the generated install payload
// — its sources of truth are src/ (bundled entry) and payload/ (static files).

import { chmodSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const payload = join(packageRoot, "payload");
const plugin = join(packageRoot, "plugin");
const extension = join(packageRoot, "extension");

// marketplace.json is not a plugin file: it is the marketplace descriptor the
// installer copies up to the openboss-local marketplace root (.codebuddy-plugin/
// marketplace.json). Recent WorkBuddy builds resolve marketplace plugins ONLY
// from that manifest, so without it the enabled openboss-EYE plugin is never
// discovered ("plugin not found in marketplace").
const STATIC_FILES = [".codebuddy-plugin", ".mcp.json", "hooks", "marketplace.json"] as const;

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
