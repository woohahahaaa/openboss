// bump-central-version.mjs — auto-bump the Central build version's minor
// segment on every `make central` (OpenBoss build convention).
//
// Rule: the version is x.y.z — the minor segment y is bumped +1 per build
// (inflated rebuilds are accepted), the major x is advanced manually by the
// maintainer, and the patch z is left untouched. The bump is written back to
// AppVersion in central/internal/app/app.go so `wogo version`, /api/config
// and the UI all report the fresh number.
//
//   bun run scripts/bump-central-version.mjs            # bump 0.2.0 -> 0.3.0
//   bun run scripts/bump-central-version.mjs --show     # print current only

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appPath = resolve(here, "../central/internal/app/app.go");
const onlyShow = process.argv.includes("--show");

const src = readFileSync(appPath, "utf8");
const re = /const\s+Version\s*=\s*"(\d+)\.(\d+)\.(\d+)"/;
const m = re.exec(src);
if (m === null) {
  console.error(`bump-central-version: Version constant not found in ${appPath}`);
  process.exit(1);
}

const [, major, minor, patch] = m;
const next = `${major}.${Number(minor) + 1}.${patch}`;
if (!onlyShow) {
  writeFileSync(appPath, src.replace(re, `const Version = "${next}"`), "utf8");
}
console.log(`central version: ${major}.${minor}.${patch} -> ${next}`);