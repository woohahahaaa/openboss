// bump-center-version.mjs — auto-bump the Center build version segment.
//
// 默认规则：version 为 x.y.z，每次构建把 minor（y）+1，patch（z）不动；
// major（x）由维护者手动升。`--patch` 改为只把 patch（最末尾的号）+1——
// release.sh 自动发布新版本时用它。改动写回 center/internal/app/app.go 的
// Version，`openboss version`、/api/config 和界面都会报新号。
//
//   bun run scripts/bump-center-version.mjs            # 0.2.0 -> 0.3.0
//   bun run scripts/bump-center-version.mjs --patch    # 0.3.0 -> 0.3.1
//   bun run scripts/bump-center-version.mjs --show     # print current only

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appPath = resolve(here, "../center/internal/app/app.go");
const onlyShow = process.argv.includes("--show");
const bumpPatch = process.argv.includes("--patch");

const src = readFileSync(appPath, "utf8");
const re = /const\s+Version\s*=\s*"(\d+)\.(\d+)\.(\d+)"/;
const m = re.exec(src);
if (m === null) {
  console.error(`bump-center-version: Version constant not found in ${appPath}`);
  process.exit(1);
}

const [, major, minor, patch] = m;
const next = bumpPatch
  ? `${major}.${minor}.${Number(patch) + 1}`
  : `${major}.${Number(minor) + 1}.${patch}`;
if (!onlyShow) {
  writeFileSync(appPath, src.replace(re, `const Version = "${next}"`), "utf8");
}
console.log(`center version: ${major}.${minor}.${patch} -> ${next}`);