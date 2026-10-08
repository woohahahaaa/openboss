#!/usr/bin/env bash
# release.sh — 构建并发布全平台产物到 GitHub Releases（curl/irm 安装路线）。
#
# 用法：
#   scripts/release.sh            # 版本取 center/internal/app/app.go 的 Version
#   scripts/release.sh 0.36.0     # 显式指定版本
#
# 产物名固定不带版本号，配合 releases/latest/download 实现"一条命令装最新"：
#   openboss-darwin-universal.tar.gz   （openboss + EYE/ + OpenBoss.app）
#   openboss-windows-amd64.zip         （openboss.exe + EYE/）
#   openboss-linux-amd64.tar.gz
#   openboss-linux-arm64.tar.gz
#   SHA256SUMS                         自升级校验清单
#   version.txt                        版本检查（/api/update 与设置页用）
#
# 同时把 install.sh / install.ps1 / README.md 同步到公开仓库的 main 分支，
# raw 安装地址（/main/install.sh）始终指向最新文档。
#
# 依赖：node/npm、go、lipo（macOS）、gh（已登录）、git、shasum。

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

RELEASE_REPO="woohahahaaa/openboss-releases"

VERSION="${1:-}"
if [ -z "$VERSION" ]; then
  VERSION="$(grep -o 'Version = "[^"]*"' center/internal/app/app.go | head -1 | sed 's/Version = "//;s/"//')"
fi
[ -n "$VERSION" ] || { echo "[release] cannot determine version (pass it as \$1)" >&2; exit 1; }

TAG="v$VERSION"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
DIST="$WORK/dist"
STAGE="$WORK/stage"
mkdir -p "$DIST" "$STAGE"

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

say "building web ($VERSION)"
(cd web && npm run build)
rm -rf center/internal/app/webui/dist
cp -R web/dist center/internal/app/webui/dist

say "building binaries"
mkdir -p "$STAGE/darwin" "$STAGE/win" "$STAGE/linux-amd64" "$STAGE/linux-arm64"
(cd center && GOOS=darwin GOARCH=amd64 go build -o "$WORK/boss-darwin-amd64" .)
(cd center && GOOS=darwin GOARCH=arm64 go build -o "$WORK/boss-darwin-arm64" .)
lipo -create "$WORK/boss-darwin-amd64" "$WORK/boss-darwin-arm64" -output "$STAGE/darwin/openboss"

say "building macOS shell app"
scripts/build-macapp.sh "$STAGE/darwin"
(cd center && GOOS=windows GOARCH=amd64 go build -o "$STAGE/win/openboss.exe" .)
(cd center && GOOS=linux GOARCH=amd64 go build -o "$STAGE/linux-amd64/openboss" .)
(cd center && GOOS=linux GOARCH=arm64 go build -o "$STAGE/linux-arm64/openboss" .)

say "staging EYE (pruned)"
for dir in "$STAGE/darwin" "$STAGE/win" "$STAGE/linux-amd64" "$STAGE/linux-arm64"; do
  rsync -a --exclude 'node_modules' --exclude 'src' --exclude '_*' EYE/ "$dir/EYE/"
done

say "packaging"
tar -czf "$DIST/openboss-darwin-universal.tar.gz" -C "$STAGE/darwin" openboss EYE OpenBoss.app
(cd "$STAGE/win" && zip -qr "$DIST/openboss-windows-amd64.zip" openboss.exe EYE)
tar -czf "$DIST/openboss-linux-amd64.tar.gz" -C "$STAGE/linux-amd64" openboss EYE
tar -czf "$DIST/openboss-linux-arm64.tar.gz" -C "$STAGE/linux-arm64" openboss EYE
printf '%s\n' "$VERSION" > "$DIST/version.txt"
(cd "$DIST" && shasum -a 256 \
  openboss-darwin-universal.tar.gz \
  openboss-windows-amd64.zip \
  openboss-linux-amd64.tar.gz \
  openboss-linux-arm64.tar.gz > SHA256SUMS)
ls -lh "$DIST"

say "publishing $TAG to $RELEASE_REPO"
if gh release view "$TAG" --repo "$RELEASE_REPO" >/dev/null 2>&1; then
  echo "[release] release $TAG already exists on $RELEASE_REPO; bump the version or delete it first" >&2
  exit 1
fi
gh release create "$TAG" --repo "$RELEASE_REPO" \
  --title "OpenBoss $VERSION" \
  --notes "OpenBoss $VERSION — macOS universal / Windows x64 / Linux x64+arm64.

Install (macOS / Linux):
  curl -fsSL https://raw.githubusercontent.com/$RELEASE_REPO/main/install.sh | sh

Install (Windows, PowerShell):
  irm https://raw.githubusercontent.com/$RELEASE_REPO/main/install.ps1 | iex

Upgrade: openboss upgrade — or use 系统设置 → 检测可更新 → 升级 in the web console." \
  "$DIST"/*

say "syncing install.sh / install.ps1 / README.md to $RELEASE_REPO"
PUB="$WORK/pub"
gh repo clone "$RELEASE_REPO" "$PUB" -- --depth 1 >/dev/null 2>&1
cp install.sh install.ps1 README.md "$PUB/"
(
  cd "$PUB"
  git add -A
  if git diff --cached --quiet; then
    echo "[release] installers already up to date"
  else
    git commit -m "sync installers for $VERSION"
    git push
  fi
)

say "done: $TAG published; users get it via install.sh / install.ps1 / openboss upgrade"
