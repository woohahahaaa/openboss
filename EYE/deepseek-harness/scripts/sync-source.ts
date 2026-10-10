// sync-source.ts — copies the canonical EYE _source files into this package
// so package-internal relative imports resolve in-package
// (EYE/_Design Doc/Architecture.md §6). Idempotent; run from `bun run scripts/sync-source.ts`
// (each package.json script syncs first).
//
// Copied files (must never be hand-edited here):
//   _source/manager.ts                  → src/manager.ts
//   _source/protocol.ts                 → src/protocol.ts
//   _source/session-lifecycle.ts        → src/session-lifecycle.ts
//   _source/identity-instance.ts        → src/identity-instance.ts
//   _source/sub-function/contract.ts    → src/sub-function/contract.ts
//   _source/sub-function/errors.ts      → src/sub-function/errors.ts
//   _source/sub-function/agents-md.ts   → src/sub-function/agents-md.ts
//   _source/manifest/manifest-schema.ts → src/manifest/manifest-schema.ts
//   _source/manifest/compose-manifest.ts → src/manifest/compose-manifest.ts
//   _source/pairing/by-host.ts          → src/pairing/by-host.ts
//   _source/pairing/by-pid.ts           → src/pairing/by-pid.ts
//   _source/tools/boss-stop.ts          → src/tools/boss-stop.ts
//   _source/tools/boss-progress.ts      → src/tools/boss-progress.ts
//
// src/manifest/manifest-source.ts is a HOST file (per-agent manifest
// definitions) and is never overwritten by this script. The seven sub-function
// implementations are HOST files too (real implementations using the dsh
// context) and are never overwritten by this script.

import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const eyeRoot = fileURLToPath(new URL("../../", import.meta.url));
const source = join(eyeRoot, "_source");
const target = join(packageRoot, "src");

const FILES: ReadonlyArray<{ from: string; to: string }> = [
  { from: join(source, "manager.ts"), to: join(target, "manager.ts") },
  { from: join(source, "session-lifecycle.ts"), to: join(target, "session-lifecycle.ts") },
  { from: join(source, "protocol.ts"), to: join(target, "protocol.ts") },
  { from: join(source, "identity-instance.ts"), to: join(target, "identity-instance.ts") },
  { from: join(source, "sub-function", "contract.ts"), to: join(target, "sub-function", "contract.ts") },
  { from: join(source, "sub-function", "errors.ts"), to: join(target, "sub-function", "errors.ts") },
  { from: join(source, "sub-function", "agents-md.ts"), to: join(target, "sub-function", "agents-md.ts") },
  { from: join(source, "manifest", "manifest-schema.ts"), to: join(target, "manifest", "manifest-schema.ts") },
  { from: join(source, "manifest", "compose-manifest.ts"), to: join(target, "manifest", "compose-manifest.ts") },
  { from: join(source, "pairing", "by-host.ts"), to: join(target, "pairing", "by-host.ts") },
  { from: join(source, "pairing", "by-pid.ts"), to: join(target, "pairing", "by-pid.ts") },
  { from: join(source, "tools", "boss-stop.ts"), to: join(target, "tools", "boss-stop.ts") },
  { from: join(source, "tools", "boss-progress.ts"), to: join(target, "tools", "boss-progress.ts") },
];

for (const file of FILES) {
  mkdirSync(dirname(file.to), { recursive: true });
  copyFileSync(file.from, file.to);
}

console.log(`[sync-source] copied ${FILES.length} canonical source files into src/`);
