#!/usr/bin/env bash
# pack.sh — 一键打包 OpenBoss 桌面版（Wails 壳）
#
# 用法：
#   ./pack.sh            # macOS universal（Intel + Apple Silicon 通用）
#   ./pack.sh mac        # 同上
#   ./pack.sh win        # Windows amd64（CGO_ENABLED=0，无需 mingw）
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

# NSIS 3.12 的部分 mac bottle 有写输出时崩溃（std::bad_alloc）的 bug。
# 用一次最小构建探测它是否真的可用，避免让 wails build -nsis 一起挂。
nsis_usable() {
  command -v makensis >/dev/null 2>&1 || return 1
  local t="/tmp/wails-nsis-probe.nsi"
  printf 'Name "p"\nOutFile "%s"\nSection\nSectionEnd\n' "/tmp/wails-nsis-probe.exe" > "$t"
  if makensis "$t" >/dev/null 2>&1; then
    rm -f /tmp/wails-nsis-probe.exe
    return 0
  fi
  return 1
}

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
    say "构建 center: windows amd64"
    (cd center && GOOS=windows GOARCH=amd64 go build -o ../wails/internal/backend/assets/boss-windows-amd64.exe .)

    say "wails build: windows/amd64"
    (cd wails && CGO_ENABLED=0 wails build -platform windows/amd64 -skipbindings)
    EXE="wails/build/bin/OpenBoss.exe"
    [ -f "$EXE" ] || { echo "[pack] Windows exe 未生成" >&2; exit 1; }

    # NSIS 安装器（可选，能力探测）
    if nsis_usable; then
      say "尝试生成 NSIS 安装器"
      rm -f wails/build/bin/OpenBoss-amd64-installer.exe
      (cd wails && CGO_ENABLED=0 wails build -platform windows/amd64 -skipbindings -nsis >/tmp/nsis-main.log 2>&1) &
      N_PID=$!
      i=0
      while [ $i -lt 180 ]; do
        [ -f wails/build/bin/OpenBoss-amd64-installer.exe ] && break
        kill -0 "$N_PID" 2>/dev/null || break
        sleep 1; i=$((i+1))
      done
      kill "$N_PID" 2>/dev/null || true
      wait "$N_PID" 2>/dev/null || true
      [ -f wails/build/bin/OpenBoss-amd64-installer.exe ] && echo "  ✅ 安装器: wails/build/bin/OpenBoss-amd64-installer.exe"
    else
      say "makensis 不可用，跳过 NSIS，用 zip 便携版"
    fi

    say "生成 zip 便携包"
    ZDIR="wails/build/bin/_ws"
    rm -rf "$ZDIR" && mkdir -p "$ZDIR"
    cp "$EXE" "$ZDIR/OpenBoss.exe"
    (cd "$ZDIR" && zip -q -r "../OpenBoss-win-x64.zip" "OpenBoss.exe")
    rm -rf "$ZDIR"
    echo
    echo "  ✅ Windows 版: $EXE"
    echo "  ✅ 便携包: wails/build/bin/OpenBoss-win-x64.zip（解压即用）"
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
    # 无需 mingw：CGO_ENABLED=0 交叉编译 Windows 目标。
    say "同步前端 dist"
    rm -rf courier/frontend/dist
    cp -R web/dist courier/frontend/dist

    say "wails build courier: windows/amd64"
    (cd courier && CGO_ENABLED=0 wails build -platform windows/amd64 -skipbindings)
    EXE="courier/build/bin/OpenBossCourier.exe"
    [ -f "$EXE" ] || { echo "[pack] Windows exe 未生成" >&2; exit 1; }

    # NSIS 安装器（可选）：仅当进程可用时尝试；检查崩溃型 bottle
    # 用真实能力探测，失败则回退 zip 便携版。
    if nsis_usable; then
      say "尝试生成 NSIS 安装器"
      rm -f courier/build/bin/OpenBossCourier-amd64-installer.exe
      (cd courier && CGO_ENABLED=0 wails build -platform windows/amd64 -skipbindings -nsis >/tmp/nsis-err.log 2>&1) &
      NSIS_PID=$!
      i=0
      while [ $i -lt 180 ]; do
        [ -f courier/build/bin/OpenBossCourier-amd64-installer.exe ] && break
        kill -0 "$NSIS_PID" 2>/dev/null || break
        sleep 1; i=$((i+1))
      done
      kill "$NSIS_PID" 2>/dev/null || true
      wait "$NSIS_PID" 2>/dev/null || true
      if [ -f courier/build/bin/OpenBossCourier-amd64-installer.exe ]; then
        echo "  ✅ 安装器: courier/build/bin/OpenBossCourier-amd64-installer.exe"
      else
        echo "  ⚠️ NSIS 未产出安装器，用 zip 便携版"
      fi
    else
      say "makensis 不可用（或为崩溃型构建），跳过 NSIS，用 zip 便携版"
    fi

    # Zip 便携版：把 exe 打包成直接解压即用的发行包。
    say "生成 zip 便携包"
    ZDIR="courier/build/bin/_wc"
    rm -rf "$ZDIR" && mkdir -p "$ZDIR"
    cp "$EXE" "$ZDIR/OpenBossCourier.exe"
    (cd "$ZDIR" && zip -q -r "../OpenBossCourier-win-x64.zip" "OpenBossCourier.exe")
    rm -rf "$ZDIR"
    echo
    echo "  ✅ Courier Windows: $EXE"
    echo "  ✅ 便携包: courier/build/bin/OpenBossCourier-win-x64.zip（解压即用）"
    ;;

  *)
    echo "用法: $0 [mac|win|courier-mac|courier-win]" >&2
    exit 2
    ;;
esac