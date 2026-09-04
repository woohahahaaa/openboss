#!/usr/bin/env bash
# pack.sh — 打包 OpenBoss（纯 PWA 方案）
#
# 用法：
#   ./pack.sh          # macOS universal（Intel + Apple Silicon 通用）
#   ./pack.sh mac      # 同上
#   ./pack.sh win      # Windows amd64
#
# 产物：
#   macOS:   build/OpenBoss.app（双击启动后端 + 打开 PWA）
#   Windows: build/OpenBoss-win-x64.zip（解压双击 OpenBoss.exe）

set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
TARGET="${1:-mac}"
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
  mac|universal)
    say "构建 boss: darwin universal (arm64 + amd64)"
    (cd center && GOOS=darwin GOARCH=amd64 go build -o /tmp/_boss-amd64 .)
    (cd center && GOOS=darwin GOARCH=arm64 go build -o /tmp/_boss-arm64 .)
    lipo -create /tmp/_boss-amd64 /tmp/_boss-arm64 -output /tmp/_boss-universal
    rm -f /tmp/_boss-amd64 /tmp/_boss-arm64

    say "组装 OpenBoss.app"
    APP="build/OpenBoss.app"
    rm -rf "$APP"
    mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

    # boss 二进制
    cp /tmp/_boss-universal "$APP/Contents/Resources/boss"
    chmod +x "$APP/Contents/Resources/boss"

    # 启动脚本
    cat > "$APP/Contents/MacOS/OpenBoss" << 'LAUNCHER'
#!/bin/bash
# OpenBoss 启动器：确保后端在跑，然后打开 PWA。
DIR="$(cd "$(dirname "$0")/.." && pwd)/Resources"
BOSS="$DIR/boss"
PORT_FILE="$HOME/.openboss/port"
DEFAULT_PORT=18799

# 读取端口（优先 port 文件，回退默认）
read_port() {
  if [ -f "$PORT_FILE" ]; then
    p=$(tr -d '[:space:]' < "$PORT_FILE")
    [ -n "$p" ] && echo "$p" || echo "$DEFAULT_PORT"
  else
    echo "$DEFAULT_PORT"
  fi
}

PORT=$(read_port)

# 检查后端是否已在跑
if curl -sf "http://127.0.0.1:$PORT/api/state" >/dev/null 2>&1; then
  open "http://127.0.0.1:$PORT"
  exit 0
fi

# 后端没跑，启动它
"$BOSS" serve &
BOSS_PID=$!
sleep 4

# 重新读端口（boss 启动后可能写入新端口）
PORT=$(read_port)

# 等端口就绪
for i in $(seq 1 10); do
  curl -sf "http://127.0.0.1:$PORT/api/state" >/dev/null 2>&1 && break
  sleep 1
done

open "http://127.0.0.1:$PORT"
LAUNCHER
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
  <key>LSMinimumSystemVersion</key><string>10.13</string>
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
    echo "     双击打开 → 自动启动后端 + 浏览器打开 PWA"
    echo "     后端常驻，关浏览器不影响；再次双击直接打开 PWA"

    # DMG
    if command -v hdiutil >/dev/null 2>&1; then
      DMG="build/OpenBoss-${VERSION}.dmg"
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
    say "构建 boss: windows amd64"
    (cd center && GOOS=windows GOARCH=amd64 go build -o /tmp/_boss-win.exe .)

    say "组装 Windows 启动器"
    WINDIR="build/OpenBoss-win"
    rm -rf "$WINDIR" && mkdir -p "$WINDIR"

    # boss 二进制
    cp /tmp/_boss-win.exe "$WINDIR/OpenBossBackend.exe"

    # 启动器（Go 编译的小 exe）
    cat > /tmp/launcher.go << 'GOLAUNCH'
package main

import (
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"time"
)

func main() {
	dir := getExeDir()
	boss := dir + string(os.PathSeparator) + "OpenBossBackend.exe"
	port := readPort()
	if port == "" { port = "18799" }

	// Check if backend already running
	if pingBackend(port) {
		openBrowser("http://127.0.0.1:" + port)
		return
	}

	// Start backend
	cmd := exec.Command(boss, "serve")
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.Dir = dir
	if err := cmd.Start(); err != nil {
		fmt.Println("启动后端失败:", err)
		os.Exit(1)
	}

	// Wait for backend
	for i := 0; i < 15; i++ {
		time.Sleep(time.Second)
		p := readPort()
		if p != "" && p != port { port = p }
		if pingBackend(port) {
			openBrowser("http://127.0.0.1:" + port)
			return
		}
	}
	fmt.Println("后端启动超时")
	os.Exit(1)
}

func readPort() string {
	home, _ := os.UserHomeDir()
	data, err := os.ReadFile(home + "/.openboss/port")
	if err != nil { return "" }
	s := string(data)
	for len(s) > 0 && (s[len(s)-1] == '\n' || s[len(s)-1] == '\r' || s[len(s)-1] == ' ') {
		s = s[:len(s)-1]
	}
	return s
}

func pingBackend(port string) bool {
	resp, err := http.Get("http://127.0.0.1:" + port + "/api/state")
	if err != nil { return false }
	resp.Body.Close()
	return resp.StatusCode < 500
}

func openBrowser(url string) {
	switch runtime.GOOS {
	case "darwin":
		exec.Command("open", url).Start()
	case "windows":
		exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	default:
		exec.Command("xdg-open", url).Start()
	}
}

func getExeDir() string {
	exe, _ := os.Executable()
	dir, _ := filepathDir(exe)
	return dir
}

func filepathDir(p string) (string, error) {
	for i := len(p) - 1; i >= 0; i-- {
		if p[i] == os.PathSeparator {
			return p[:i], nil
		}
	}
	return ".", nil
}
GOLAUNCH

    # 编译启动器（windows amd64）
    GOOS=windows GOARCH=amd64 go build -ldflags "-s -w" -o "$WINDIR/OpenBoss.exe" /tmp/launcher.go

    # zip
    (cd build && zip -q -r "OpenBoss-win-x64.zip" "OpenBoss-win")
    rm -rf "$WINDIR"

    echo
    echo "  ✅ Windows: build/OpenBoss-win-x64.zip"
    echo "     解压后双击 OpenBoss.exe → 启动后端 + 打开浏览器 PWA"
    ;;

  *)
    echo "用法: $0 [mac|win]" >&2
    exit 2
    ;;
esac
