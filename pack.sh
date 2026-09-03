#!/usr/bin/env bash
# pack.sh — 一键打包 OpenBoss 桌面版（Wails 壳）
#
# 用法：
#   ./pack.sh            # macOS universal（Intel + Apple Silicon 通用）
#   ./pack.sh mac        # 同上
#   ./pack.sh win        # Windows amd64（需 mingw 工具链）
#   ./pack.sh courier-mac  # OpenBoss Courier 远程连接器 macOS universal
#   ./pack.sh courier-win  # OpenBoss Courier 远程连接器 Windows amd64
#
# 产物：
#   macOS:   wails/build/bin/OpenBoss.app（主程序）
#            courier/build/bin/OpenBossCourier.app（远程连接器）
#   Windows: wails/build/bin/OpenBoss.exe
#            courier/build/bin/OpenBossCourier.exe

set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

TARGET="${1:-mac}"
export PATH="$PATH:$(go env GOPATH)/bin"

need() { command -v "$1" >/dev/null 2>&1 || { echo "[pack] 缺少工具: $1" >&2; exit 1; }; }
say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

need node; need go; need wails

# 构建前端（主程序与 Courier 共用同一份 web/dist）
say "构建 web 前端"
(cd web && npm run build)
rm -rf wails/frontend/dist
cp -R web/dist wails/frontend/dist

# ---------------------------------------------------------------------------
# 2. 按目标平台打包
# ---------------------------------------------------------------------------
case "$TARGET" in
  mac|universal)
    say "构建 center: darwin universal (arm64 + amd64)"
    (cd center && GOOS=darwin GOARCH=amd64 go build -o ../wails/internal/backend/assets/_boss-amd64 .)
    (cd center && GOOS=darwin GOARCH=arm64 go build -o ../wails/internal/backend/assets/_boss-arm64 .)
    lipo -create \
      wails/internal/backend/assets/_boss-amd64 \
      wails/internal/backend/assets/_boss-arm64 \
      -output wails/internal/backend/assets/boss-darwin-universal
    rm -f wails/internal/backend/assets/_boss-amd64 wails/internal/backend/assets/_boss-arm64

    say "wails build: darwin/universal"
    (cd wails && wails build -platform darwin/universal -skipbindings)

    APP="wails/build/bin/OpenBoss.app"
    echo
    echo "  ✅ macOS 版: $APP"
    echo "     双击打开；关闭窗口=隐藏，托盘「完全退出」=前后端一起退出"
    echo "     若已有后端在跑会显示「已在运行」首屏提示"
    if command -v hdiutil >/dev/null 2>&1; then
      VERSION="$(grep -o 'Version = "[^"]*"' center/internal/app/app.go | head -1 | sed 's/Version = "//;s/"//')"
      DMG="wails/build/bin/OpenBoss-${VERSION}.dmg"
      say "生成 dmg: $DMG"
      DMGDIR="wails/build/bin/_dmg"
      rm -rf "$DMGDIR" && mkdir -p "$DMGDIR"
      cp -R "$APP" "$DMGDIR/"
      ln -s /Applications "$DMGDIR/Applications"
      # 两步法：UDRW 原始镜像 → convert 压缩成 UDZO。直接 create UDZO 在
      # macOS 15 上对 fat universal 二进制的 srcfolder 打包有 bug（报
      # "设备上无剩余空间"），convert 路径稳定。
      RAW="wails/build/bin/_raw.dmg"
      rm -f "$DMG" "$RAW"
      hdiutil create -volname OpenBoss -srcfolder "$DMGDIR" -ov -format UDRW "$RAW" >/dev/null
      hdiutil convert -format UDZO -o "$DMG" "$RAW" >/dev/null
      rm -f "$RAW"
      rm -rf "$DMGDIR"
      echo "  ✅ DMG: $DMG"
    fi
    ;;

  win|windows)
    need x86_64-w64-mingw32-gcc
    say "构建 center: windows amd64"
    (cd center && GOOS=windows GOARCH=amd64 go build -o ../wails/internal/backend/assets/boss-windows-amd64.exe .)

    say "wails build: windows/amd64"
    (cd wails && wails build -platform windows/amd64 -skipbindings)
    echo
    echo "  ✅ Windows 版: wails/build/bin/OpenBoss.exe"
    ;;

  courier-mac)
    say "courrier：同步前端 dist"
    rm -rf courier/frontend/dist
    cp -R web/dist courier/frontend/dist

    say "wails build courier: darwin/universal"
    (cd courier && wails build -platform darwin/universal -skipbindings)

    CAPP="courier/build/bin/OpenBoss Courier.app"
    echo
    echo "  ✅ Courier macOS 版: $CAPP"
    if command -v hdiutil >/dev/null 2>&1; then
      VERSION="$(grep -o 'Version = "[^"]*"' center/internal/app/app.go | head -1 | sed 's/Version = "//;s/"//')"
      CDMG="courier/build/bin/OpenBossCourier-${VERSION}.dmg"
      say "生成 courier dmg: $CDMG"
      CDMGDIR="courier/build/bin/_dmg"
      rm -rf "$CDMGDIR" && mkdir -p "$CDMGDIR"
      cp -R "$CAPP" "$CDMGDIR/"
      ln -s /Applications "$CDMGDIR/Applications"
      CRAW="courier/build/bin/_raw.dmg"
      rm -f "$CDMG" "$CRAW"
      hdiutil create -volname "OpenBoss Courier" -srcfolder "$CDMGDIR" -ov -format UDRW "$CRAW" >/dev/null
      hdiutil convert -format UDZO -o "$CDMG" "$CRAW" >/dev/null
      rm -f "$CRAW"
      rm -rf "$CDMGDIR"
      echo "  ✅ Courier DMG: $CDMG"
    fi
    ;;

  courier-win)
    need x86_64-w64-mingw32-gcc
    say "courrier：同步前端 dist"
    rm -rf courier/frontend/dist
    cp -R web/dist courier/frontend/dist

    say "wails build courier: windows/amd64"
    (cd courier && wails build -platform windows/amd64 -skipbindings)
    echo
    echo "  ✅ Courier Windows 版: courier/build/bin/OpenBossCourier.exe"
    ;;

  *)
    echo "用法: $0 [mac|win|courier-mac|courier-win]" >&2
    exit 2
    ;;
esac