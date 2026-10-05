#!/usr/bin/env bash
# release.sh — 发布 macOS universal 版本，并同步 Homebrew tap。
#
# 用法：
#   scripts/release.sh            # 版本取 center/internal/app/app.go 的 Version
#   scripts/release.sh 0.36.0     # 显式指定版本
#
# 流程：
#   1. 构建 web/dist 并同步进 boss embed 目录
#   2. 构建 boss（darwin arm64 + amd64），lipo 成 universal，暂存为 openboss，
#      与裁剪过的 EYE/ 一起打成 tar.gz
#   3. 上传到公开仓库 woohahahaaa/openboss-releases，创建 v<version> release
#   4. 改写 woohahahaaa/homebrew-tap 里 Formula/openboss.rb 的 url/sha256/version
#      并推送
#
# 注意：Homebrew 不会自动跟随主仓库——每次发版都要跑这个脚本（或以后把它
# 搬进 CI），用户才会在 `brew upgrade` 里拿到新版本。
#
# 依赖：node/npm、go、lipo、gh（已登录）、git、python3。

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

RELEASE_REPO="woohahahaaa/openboss-releases"
TAP_REPO="woohahahaaa/homebrew-tap"

VERSION="${1:-}"
if [ -z "$VERSION" ]; then
  VERSION="$(grep -o 'Version = "[^"]*"' center/internal/app/app.go | head -1 | sed 's/Version = "//;s/"//')"
fi
[ -n "$VERSION" ] || { echo "[release] cannot determine version (pass it as \$1)" >&2; exit 1; }

TAG="v$VERSION"
ASSET="openboss_${VERSION}_darwin_universal.tar.gz"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

say "building web ($VERSION)"
(cd web && npm run build)
rm -rf center/internal/app/webui/dist
cp -R web/dist center/internal/app/webui/dist

say "building universal boss"
mkdir -p "$WORK/stage"
(cd center && GOOS=darwin GOARCH=amd64 go build -o "$WORK/boss-amd64" .)
(cd center && GOOS=darwin GOARCH=arm64 go build -o "$WORK/boss-arm64" .)
lipo -create "$WORK/boss-amd64" "$WORK/boss-arm64" -output "$WORK/stage/openboss"
chmod +x "$WORK/stage/openboss"

say "staging openboss + EYE"
rsync -a --exclude 'node_modules' --exclude 'src' --exclude '_*' EYE/ "$WORK/stage/EYE/"
tar -czf "$WORK/$ASSET" -C "$WORK/stage" openboss EYE
SHA="$(shasum -a 256 "$WORK/$ASSET" | awk '{print $1}')"
echo "[release] asset:  $ASSET"
echo "[release] sha256: $SHA"

say "publishing $TAG to $RELEASE_REPO"
if gh release view "$TAG" --repo "$RELEASE_REPO" >/dev/null 2>&1; then
  echo "[release] release $TAG already exists on $RELEASE_REPO; bump the version or delete it first" >&2
  exit 1
fi
gh release create "$TAG" --repo "$RELEASE_REPO" \
  --title "OpenBoss $VERSION — macOS universal" \
  --notes "macOS universal (arm64 + amd64). Install: \`brew install woohahahaaa/tap/openboss\`" \
  "$WORK/$ASSET"

say "bumping Formula/openboss.rb in $TAP_REPO"
TAPDIR="$WORK/tap"
gh repo clone "$TAP_REPO" "$TAPDIR" -- --depth 1 >/dev/null 2>&1
FORMULA="$TAPDIR/Formula/openboss.rb"
python3 - "$FORMULA" "$SHA" "https://github.com/$RELEASE_REPO/releases/download/$TAG/$ASSET" <<'PY'
import re, sys
path, sha, url = sys.argv[1:4]
src = open(path).read()
src = re.sub(r'^  url ".*"', '  url "%s"' % url, src, count=1, flags=re.M)
src = re.sub(r'^  sha256 ".*"', '  sha256 "%s"' % sha, src, count=1, flags=re.M)
open(path, "w").write(src)
PY
(cd "$TAPDIR" && git add -A && git commit -m "openboss $VERSION" && git push)

say "done: $TAG published; brew users get it via \`brew update && brew upgrade openboss\`"
