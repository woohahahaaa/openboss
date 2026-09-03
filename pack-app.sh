#!/usr/bin/env bash
# pack-app.sh — build a portable macOS app for Wogo/OpenBoss.
#
# Produces, in ./electron/dist:
#   OpenBoss.app               — the runnable app (double-click to launch)
#   OpenBoss-<ver>-<arch>.dmg  — a drag-in install image (needs hdiutil)
#
# It builds the web UI, builds the Go center binary, and bundles both inside
# an Electron-backed .app (electron/) with a menu-bar tray. Closing the window
# hides it to the tray; only "退出"/Cmd+Q stops the backend too.
#
# Usage:
#   ./pack-app.sh         # full build (web + center + electron shell)
#   ./pack-app.sh --fast  # reuse existing web/dist + bin/boss, repack only
#
# Requirements: macOS 10.15+, node/npm, go, Xcode command line tools
#               (sips/iconutil/codesign; hdiutil only for the dmg).

set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

APP_NAME="OpenBoss"
BUNDLE_ID="com.openboss.wogo"
FAST=0
if [[ "${1:-}" == "--fast" ]]; then FAST=1; fi

ELEC_DIR="$ROOT/electron"
VERSION="$(node -p "require('$ELEC_DIR/package.json').version")"
ARCH="$(uname -m)"
STAGE="$ELEC_DIR/dist"
APP="$STAGE/$APP_NAME.app"
DMG="$STAGE/${APP_NAME}-${VERSION}-${ARCH}.dmg"

need() {
  command -v "$1" >/dev/null 2>&1 || { echo "[pack] missing tool: $1" >&2; exit 1; }
}

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

for t in node npm go sips iconutil codesign; do need "$t"; done

# ---------------------------------------------------------------------------
# 1. Build the web UI (unless --fast)
# ---------------------------------------------------------------------------
if [ "$FAST" -eq 1 ]; then
  [ -d "$ROOT/web/dist" ] || { echo "[pack] --fast requires an existing web/dist" >&2; exit 1; }
  say "skipping web build (--fast)"
else
  say "building web UI"
  (cd web && npm run build)
fi

# ---------------------------------------------------------------------------
# 2. Build the Go center binary (unless --fast)
# ---------------------------------------------------------------------------
if [ "$FAST" -eq 1 ]; then
  [ -x "$ROOT/bin/boss" ] || { echo "[pack] --fast requires an existing bin/boss" >&2; exit 1; }
  say "skipping center build (--fast)"
else
  say "building center binary (bin/boss)"
  # Mirror Makefile: refresh the sealed plugin policy before compiling.
  if [ -f "$ROOT/EYE/_compatible/compatible.json" ]; then
    cp "$ROOT/EYE/_compatible/compatible.json" "$ROOT/center/internal/pluginpolicy/compatible.json"
  else
    echo "[pack] warning: EYE/_compatible/compatible.json not found; embedding existing policy"
  fi
  (cd center && go build -o ../bin/boss .)
fi

# ---------------------------------------------------------------------------
# 3. Electron shell: install if missing
# ---------------------------------------------------------------------------
say "checking electron shell"
ELEC_PKG="$ELEC_DIR/node_modules/electron/dist"
[ -d "$ELEC_DIR/node_modules/electron" ] || {
  echo "[pack] installing electron (first run, downloads ~100MB)..."
  (cd "$ELEC_DIR" && npm install)
}
if [ -d "$ELEC_PKG/Electron.app" ]; then ELEC_APP="$ELEC_PKG/Electron.app"; else ELEC_APP="$ELEC_PKG"; fi
[ -x "$ELEC_APP/Contents/MacOS/Electron" ] || { echo "[pack] electron binary not found at $ELEC_APP" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 4. Assemble the .app bundle
# ---------------------------------------------------------------------------
say "assembling $APP"
rm -rf "$STAGE"
mkdir -p "$APP/Contents"

# electron's own bundle (frameworks, helper apps, icons)
cp -R "$ELEC_APP/Contents/." "$APP/Contents/"

# rename the executable to our app name
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/Wogo"
chmod +x "$APP/Contents/MacOS/Wogo"

# app metadata
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>Wogo</string>
  <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>$APP_NAME</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>CFBundleIconFile</key><string>openboss.icns</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
EOF

# backend + frontend + shell payload
APPROOT="$APP/Contents/Resources/app"
mkdir -p "$APPROOT/dist" "$APPROOT/bin" "$APPROOT/resources"

cp "$ELEC_DIR/main.js" "$ELEC_DIR/package.json" "$APPROOT/"
cp -R "$ROOT/web/dist"/. "$APPROOT/dist/"
cp "$ROOT/bin/boss" "$APPROOT/bin/boss"
chmod +x "$APPROOT/bin/boss"

# EYE directory: agent plugin manifests + bundles (node_modules are build-time
# only and not needed at runtime — exclude to save ~524 MB).
say "copying EYE directory"
rsync -a --exclude='node_modules' "$ROOT/EYE/" "$APPROOT/EYE/"

# ---- tray icons (generated, no runtime deps) ----
say "generating tray icons"
node "$ELEC_DIR/scripts/make-tray-icon.mjs" "$APPROOT/resources"

# ---- dock / app icon from the PWA icon ----
ICON_TMP="$STAGE/_icon"
ICONSET="$ICON_TMP/openboss.iconset"
mkdir -p "$ICONSET"
ICON_SRC="$ROOT/web/public/icon-512.png"
if [ -f "$ICON_SRC" ]; then
  say "generating app icon from PWA logo"
  # Generate every iconset size by downscaling the 512x512 source.
  for s in 16 32 128 256 512; do
    sips -z $s $s "$ICON_SRC" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null 2>&1 || true
  done
  # @2x variants (double the point size)
  for s in 16 32 128 256; do
    sips -z $((s*2)) $((s*2)) "$ICON_SRC" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null 2>&1 || true
  done
  # 512@2x needs 1024 — upscale the 512 source
  sips -z 1024 1024 "$ICON_SRC" --out "$ICONSET/icon_512x512@2x.png" >/dev/null 2>&1 || true
  cat > "$ICONSET/Contents.json" <<JSON
{
  "images": [
    { "filename": "icon_16x16.png", "size": "16", "idiom": "mac", "scale": "1x" },
    { "filename": "icon_16x16@2x.png", "size": "16", "idiom": "mac", "scale": "2x" },
    { "filename": "icon_32x32.png", "size": "32", "idiom": "mac", "scale": "1x" },
    { "filename": "icon_32x32@2x.png", "size": "32", "idiom": "mac", "scale": "2x" },
    { "filename": "icon_128x128.png", "size": "128", "idiom": "mac", "scale": "1x" },
    { "filename": "icon_128x128@2x.png", "size": "128", "idiom": "mac", "scale": "2x" },
    { "filename": "icon_256x256.png", "size": "256", "idiom": "mac", "scale": "1x" },
    { "filename": "icon_256x256@2x.png", "size": "256", "idiom": "mac", "scale": "2x" },
    { "filename": "icon_512x512.png", "size": "512", "idiom": "mac", "scale": "1x" },
    { "filename": "icon_512x512@2x.png", "size": "512", "idiom": "mac", "scale": "2x" }
  ],
  "info": { "author": "xcode", "version": 1 }
}
JSON
  iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/openboss.icns"
  # Also copy as the dock icon used by Electron at runtime
  cp "$ICON_SRC" "$APPROOT/resources/appIcon.png"
else
  echo "[pack] warning: web/public/icon-512.png not found; app keeps the default Electron icon"
fi

# ---------------------------------------------------------------------------
# 5. Ad-hoc sign (local runs; arm64 needs a valid signature to launch)
# ---------------------------------------------------------------------------
say "ad-hoc signing"
codesign --force --deep --sign - "$APP" 2>/dev/null || \
  codesign --force --deep --sign - "$APP"

# ---------------------------------------------------------------------------
# 6. DMG (optional)
# ---------------------------------------------------------------------------
if command -v hdiutil >/dev/null 2>&1; then
  say "building dmg"
  DMGDIR="$STAGE/_dmg"
  rm -rf "$DMGDIR"
  mkdir -p "$DMGDIR"
  cp -R "$APP" "$DMGDIR/"
  ln -s /Applications "$DMGDIR/Applications"
  hdiutil create -volname "$APP_NAME" -srcfolder "$DMGDIR" -ov -format UDZO "$DMG" >/dev/null
  rm -rf "$DMGDIR"
else
  echo "[pack] hdiutil not found; skipping dmg"
fi

rm -rf "$STAGE/_icon"

say "done"
echo
echo "  App: $APP"
if command -v hdiutil >/dev/null 2>&1; then echo "  DMG: $DMG"; fi
echo
echo "  double-click $APP_NAME.app to launch. Close window = hide to menu bar;"
echo "  tray menu 退出 (or Cmd+Q) quits front-end and backend together."
echo
echo "  first launch on this Mac may ask to accept the app (System Settings ->"
echo "  Privacy & Security). Copying to another Mac: run"
echo "    xattr -dr com.apple.quarantine \"$APP\""
echo "  before first open (or right-click Open), and note the app is built for"
echo "  $ARCH (rebuilding on an Intel Mac produces an x86_64 build)."