#!/usr/bin/env bash
# pack.sh — 打包 OpenBoss（纯 PWA 方案）
#
# 用法：
#   ./pack.sh              # macOS universal（Intel + Apple Silicon 通用）
#   ./pack.sh mac          # 同上
#   ./pack.sh win          # Windows amd64
#   ./pack.sh all          # 两个平台一起打
#   ./pack.sh mac --port 19000   # 打包默认端口改成 19000（默认 18799）
#
# 端口说明：Center 前后端共用一个端口，默认 18799。`--port N` 会把 N 编译进
# 产物的默认值；目标机器首次运行时 Center 绑定 N 并把 N 写进 ~/.openboss/port，
# 每个 EYE 插件启动时读该文件，所以换端口只需重启 Agent，不用重装插件。
#
# 产物（带时间戳后缀）：
#   macOS:   build/OpenBoss.app + build/OpenBoss-<版本>-<时间戳>.dmg
#   Windows: build/OpenBoss-win-x64-<时间戳>.zip（解压双击 OpenBoss.exe）

set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
. "$ROOT/scripts/port.sh"

TARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --port|-p)
      [ $# -ge 2 ] || { echo "[pack] $1 needs a value" >&2; exit 2; }
      set_port_value "$2"
      OPENBOSS_PORT_GIVEN=1
      shift 2
      ;;
    --port=*)
      set_port_value "${1#--port=}"
      OPENBOSS_PORT_GIVEN=1
      shift
      ;;
    mac|universal|win|windows|all|both)
      TARGET="$1"
      shift
      ;;
    *)
      echo "用法: $0 [mac|win|all] [--port N]" >&2
      exit 2
      ;;
  esac
done
[ -n "$TARGET" ] || TARGET="mac"

# Only bake a port into the binary when the user asked for one; the normal
# build keeps the source default (config.DefaultPort).
BUILD_PORT_LDFLAG=""
if [ "$OPENBOSS_PORT_GIVEN" -eq 1 ]; then
  BUILD_PORT_LDFLAG="-X github.com/woohahahaaa/wogo/center/internal/config.BuildPort=$OPENBOSS_PORT"
fi

STAMP="$(date +%Y%m%d-%H%M)"
VERSION="$(grep -o 'Version = "[^"]*"' center/internal/app/app.go | head -1 | sed 's/Version = "//;s/"//')"

need() { command -v "$1" >/dev/null 2>&1 || { echo "[pack] 缺少工具: $1" >&2; exit 1; }; }
say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

need node; need go

# ---------------------------------------------------------------------------
# 1. 构建前端
# ---------------------------------------------------------------------------
say "构建 web 前端"
(cd web && npm run build)

# 复制 dist 到 boss embed 目录
say "同步 dist 到 boss embed"
rm -rf center/internal/app/webui/dist
cp -R web/dist center/internal/app/webui/dist

# ---------------------------------------------------------------------------
# 2. 按 platform 打包
# ---------------------------------------------------------------------------
case "$TARGET" in
  all|both)
    say "打包全部平台 (mac + win)"
    if [ "$OPENBOSS_PORT_GIVEN" -eq 1 ]; then
      "$0" mac --port "$OPENBOSS_PORT"
      "$0" win --port "$OPENBOSS_PORT"
    else
      "$0" mac
      "$0" win
    fi
    ;;

  mac|universal)
    say "构建 boss: darwin universal (arm64 + amd64)"
    (cd center && GOOS=darwin GOARCH=amd64 go build -ldflags "$BUILD_PORT_LDFLAG" -o /tmp/_boss-amd64 .)
    (cd center && GOOS=darwin GOARCH=arm64 go build -ldflags "$BUILD_PORT_LDFLAG" -o /tmp/_boss-arm64 .)
    lipo -create /tmp/_boss-amd64 /tmp/_boss-arm64 -output /tmp/_boss-universal
    rm -f /tmp/_boss-amd64 /tmp/_boss-arm64

    say "组装 OpenBoss.app"
    APP="build/OpenBoss.app"
    rm -rf "$APP"
    mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

    # boss 二进制
    cp /tmp/_boss-universal "$APP/Contents/Resources/boss"
    chmod +x "$APP/Contents/Resources/boss"

    # EYE 插件目录（boss 按 <exe目录>/EYE/<agent>/manifest.json 扫描安装源；
    # 排除构建用 node_modules/src 与 _ 前缀的开发目录）
    say "打包 EYE 插件目录"
    rsync -a --exclude 'node_modules' --exclude 'src' --exclude '_*' EYE/ "$APP/Contents/Resources/EYE/"

    say "编译 macOS 壳 (Swift WKWebView)"
    swiftc shell/macos/OpenBoss.swift -O -target x86_64-apple-macos10.15 -o /tmp/_shell-x86
    swiftc shell/macos/OpenBoss.swift -O -target arm64-apple-macos10.15 -o /tmp/_shell-arm64
    lipo -create /tmp/_shell-x86 /tmp/_shell-arm64 -output "$APP/Contents/MacOS/OpenBoss"
    rm -f /tmp/_shell-x86 /tmp/_shell-arm64
    chmod +x "$APP/Contents/MacOS/OpenBoss"

    # Info.plist
    cat > "$APP/Contents/Info.plist" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>OpenBoss</string>
  <key>CFBundleIdentifier</key><string>com.openboss.wogo</string>
  <key>CFBundleName</key><string>OpenBoss</string>
  <key>CFBundleDisplayName</key><string>OpenBoss</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

    # 图标（从 PWA logo 生成）
    if [ -f web/public/icon-512.png ]; then
      ICONSET="$APP/Contents/Resources/icon.iconset"
      mkdir -p "$ICONSET"
      for s in 16 32 128 256 512; do
        sips -z $s $s web/public/icon-512.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null 2>&1 || true
        sips -z $((s*2)) $((s*2)) web/public/icon-512.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null 2>&1 || true
      done
      iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/iconfile.icns" 2>/dev/null || true
      rm -rf "$ICONSET"
    fi

    # 签名
    codesign --force --deep --sign - "$APP" 2>/dev/null || true

    echo
    echo "  ✅ macOS: $APP"
    echo "     双击打开 → 自动启动后端 + 独立 WKWebView 窗口（原生 App，非浏览器标签页）"
    echo "     后端常驻，关窗口不影响；再次双击直接开窗"

    # DMG
    if command -v hdiutil >/dev/null 2>&1; then
      DMG="build/OpenBoss-${VERSION}-${STAMP}.dmg"
      say "生成 dmg: $DMG"
      DMGDIR="build/_dmg"
      rm -rf "$DMGDIR" && mkdir -p "$DMGDIR"
      cp -R "$APP" "$DMGDIR/"
      ln -s /Applications "$DMGDIR/Applications"
      RAW="build/_raw.dmg"
      rm -f "$DMG" "$RAW"
      hdiutil create -volname OpenBoss -srcfolder "$DMGDIR" -ov -format UDRW "$RAW" >/dev/null
      hdiutil convert -format UDZO -o "$DMG" "$RAW" >/dev/null
      rm -f "$RAW"
      rm -rf "$DMGDIR"
      echo "  ✅ DMG: $DMG"
    fi
    ;;

  win|windows)
    say "构建 boss: windows amd64 (单文件桌面版: 后端 + WebView2 壳)"
    WINDIR="build/OpenBoss-win"
    rm -rf "$WINDIR" && mkdir -p "$WINDIR"
    WIN_LDFLAGS="-s -w -H windowsgui"
    if [ -n "$BUILD_PORT_LDFLAG" ]; then
      WIN_LDFLAGS="$WIN_LDFLAGS $BUILD_PORT_LDFLAG"
    fi
    (cd center && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "$WIN_LDFLAGS" -o "$ROOT/$WINDIR/OpenBoss.exe" .)

    # EYE 插件目录（OpenBoss.exe 按 <exe目录>/EYE/<agent>/manifest.json 扫描）
    say "打包 EYE 插件目录"
    rsync -a --exclude 'node_modules' --exclude 'src' --exclude '_*' EYE/ "$WINDIR/EYE/"

    # zip（文件名带时间戳，每次都是新文件，历史产物保留）
    (cd build && zip -q -r "OpenBoss-win-x64-${STAMP}.zip" "OpenBoss-win")
    rm -rf "$WINDIR"

    echo
    echo "  ✅ Windows: build/OpenBoss-win-x64-${STAMP}.zip"
    echo "     解压后双击 OpenBoss.exe → 内启后端 + 独立 WebView2 窗口（单文件、无黑框）"
    ;;

  *)
    echo "用法: $0 [mac|win|all] [--port N]" >&2
    exit 2
    ;;
esac
