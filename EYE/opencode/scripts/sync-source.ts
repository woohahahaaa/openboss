// sync-source.ts — copies the canonical EYE _source files into this package
// so package-internal relative imports resolve in-package
// (EYE/Architecture.md §6). Idempotent; run from `bun run scripts/sync-source.ts`
// (each package.json script syncs first).
//
// Copied files (must never be hand-edited here):
//   _source/manager.ts                → src/manager.ts
//   _source/protocol.ts               → src/protocol.ts
//   _source/sub-function/contract.ts  → src/sub-function/contract.ts
//   _source/manifest/*.ts             → src/manifest/*.ts
//
// The six sub-function implementations are HOST files (real implementations
// using the OpenCode SDK adapter) and are never overwritten by this script.

import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const eyeRoot = fileURLToPath(new URL("../../", import.meta.url));
const source = join(eyeRoot, "_source");
const target = join(packageRoot, "src");

const FILES: ReadonlyArray<{ from: string; to: string }> = [
  { from: join(source, "manager.ts"), to: join(target, "manager.ts") },
  { from: join(source, "protocol.ts"), to: join(target, "protocol.ts") },
  { from: join(source, "sub-function", "contract.ts"), to: join(target, "sub-function", "contract.ts") },
  { from: join(source, "manifest", "manifest-schema.ts"), to: join(target, "manifest", "manifest-schema.ts") },
  { from: join(source, "manifest", "manifest-source.ts"), to: join(target, "manifest", "manifest-source.ts") },
  { from: join(source, "manifest", "compose-manifest.ts"), to: join(target, "manifest", "compose-manifest.ts") },
];

for (const file of FILES) {
  mkdirSync(dirname(file.to), { recursive: true });
  copyFileSync(file.from, file.to);
}

console.log(`[sync-source] copied ${FILES.length} canonical source files into src/`);
