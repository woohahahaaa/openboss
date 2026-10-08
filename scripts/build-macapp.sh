#!/bin/sh
# build-macapp.sh — 编译 macOS 极简外壳 OpenBoss.app（WKWebView，只打开本机控制台）。
#
# 用法：
#   scripts/build-macapp.sh [输出目录]     # 默认 dist/，产出 <输出目录>/OpenBoss.app
#
# 依赖 swiftc（Xcode Command Line Tools）、lipo、sips、iconutil；产物为
# arm64 + x86_64 通用二进制，末尾自动 ad-hoc 签名（本机运行无需开发者证书）。
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/dist}"
SRC="$ROOT/macapp/OpenBoss.swift"
ICON_SRC="$ROOT/web/public/icon-512.png"

command -v swiftc >/dev/null 2>&1 || {
  echo "[macapp] swiftc not found — install Xcode Command Line Tools first" >&2
  exit 1
}
[ -f "$SRC" ] || { echo "[macapp] missing $SRC" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "[macapp] compiling (arm64 + x86_64) ..."
swiftc -O -target arm64-apple-macos12.0 -o "$WORK/openboss-arm64" "$SRC"
swiftc -O -target x86_64-apple-macos12.0 -o "$WORK/openboss-x64" "$SRC"
lipo -create "$WORK/openboss-arm64" "$WORK/openboss-x64" -output "$WORK/openboss"

APP="$OUT/OpenBoss.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$WORK/openboss" "$APP/Contents/MacOS/OpenBoss"
chmod +x "$APP/Contents/MacOS/OpenBoss"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>OpenBoss</string>
  <key>CFBundleDisplayName</key><string>OpenBoss</string>
  <key>CFBundleIdentifier</key><string>dev.openboss.app</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>OpenBoss</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>
</dict>
</plist>
PLIST

if [ -f "$ICON_SRC" ] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  mkdir -p "$WORK/icon.iconset"
  for s in 16 32 128 256 512; do
    sips -z "$s" "$s" "$ICON_SRC" --out "$WORK/icon.iconset/icon_${s}x${s}.png" >/dev/null
    sips -z "$((s * 2))" "$((s * 2))" "$ICON_SRC" --out "$WORK/icon.iconset/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$WORK/icon.iconset" -o "$APP/Contents/Resources/icon.icns"
fi

codesign --force -s - "$APP" >/dev/null 2>&1 || true
echo "[macapp] built: $APP"
