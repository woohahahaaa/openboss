// bump-center-version.mjs — Center 版本号自增（写回 center/internal/app/app.go 的
// Version；`openboss version`、/api/config 和界面都报这个号）。
//
// 规则：版本是 x.y.z，**任何一位上升，它右边所有位归零**。
//
//   --release（发布用）  中间位 +1、末位归零：1.8.30 -> 1.9.0
//   （默认，构建用）     末位 +1（右边没有位了，无需归零）：1.8.29 -> 1.8.30
//
// 也就是「只有发布才动中间位」：线上发出去的版本永远是 x.y.0（发布序号一生一
// 次、单调递增），本地构建号在末位上自增、不会上线。
// major（x）由维护者手动升——手动升的那次记得自己把 y、z 归零。
//
//   bun run scripts/bump-center-version.mjs            # 0.2.0 -> 0.2.1（构建）
//   bun run scripts/bump-center-version.mjs --release  # 0.2.1 -> 0.3.0（发布）
//   bun run scripts/bump-center-version.mjs --show     # 只打印当前值

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appPath = resolve(here, "../center/internal/app/app.go");
const onlyShow = process.argv.includes("--show");
const isRelease = process.argv.includes("--release");
if (process.argv.includes("--patch")) {
  console.error("bump-center-version: --patch 已改名 --release（发布：中间位 +1、末位归零）");
  process.exit(2);
}

const src = readFileSync(appPath, "utf8");
const re = /const\s+Version\s*=\s*"(\d+)\.(\d+)\.(\d+)"/;
const m = re.exec(src);
if (m === null) {
  console.error(`bump-center-version: Version constant not found in ${appPath}`);
  process.exit(1);
}

const [, major, minor, patch] = m;
const next = isRelease
  ? `${major}.${Number(minor) + 1}.0`
  : `${major}.${minor}.${Number(patch) + 1}`;
if (!onlyShow) {
  writeFileSync(appPath, src.replace(re, `const Version = "${next}"`), "utf8");
}
console.log(`center version: ${major}.${minor}.${patch} -> ${next}`);
