#!/usr/bin/env sh
# project.sh — OpenBoss（wogo）的 woohkit 接入。契约见 alive/woohkit/CONTRACT.md。
#
# 这里只有「本项目是什么栈、怎么构建、怎么打包」；守护、停栈、端口、发布流水线
# 都在 kit 里。alive/ 下的入口（alive.sh / release.sh）与 woohkit/ 快照由 kit
# 同步，勿手改。

# ===========================================================================
# 一、项目信息
# ===========================================================================

# 身份与默认端口在 alive/woohkit.json（name / id / defaultPort）。

STATE_DIR="${OPENBOSS_STATE_DIR:-$HOME/.openboss}"
BIN="${OPENBOSS_HOME:-$STATE_DIR}/app/openboss"
LOG_STEM="center"

WEB_DIR="$ROOT_DIR/web"
EMBED_DIR="$ROOT_DIR/center/internal/app/webui/dist"
VITE_PORT=18006
EXTRA_PORTS="$VITE_PORT"

# ===========================================================================
# 二、alive
# ===========================================================================

# web_dist_stale — 前端产物是否落后于源码：dist 缺失，或 src/public/构建配置
# 比 dist/index.html 新 → 需要重编。二进制内嵌的前端若比服务端必需功能标记旧，
# 服务器发出去的旧前端每次保存都会被 422 拒绝，刷新/注销 SW 都救不了
#（2026-10 实际事故：center 重编了、web 没重编，用户被卡死）。
web_dist_stale() {
  [ -f "$WEB_DIR/dist/index.html" ] || return 0
  [ -n "$(find "$WEB_DIR/src" "$WEB_DIR/public" "$WEB_DIR/index.html" "$WEB_DIR/vite.config.ts" "$WEB_DIR/package.json" -newer "$WEB_DIR/dist/index.html" -print -quit 2>/dev/null)" ]
}

# build_boss — Go 编译到共享安装位置（与 install.sh/自升级同一路径），并把
# EYE/ 按发行包同一套裁剪规则同步到二进制旁边（<exeDir>/EYE）。
build_boss() {
  # 内嵌副本必须跟得上前端源码：落后就先重编前端，再同步嵌入副本。绝不把
  # 一份旧 web/dist 嵌进二进制（旧前端 = 每次保存被保存门 422 拒绝）。
  if [ -d "$WEB_DIR" ] && web_dist_stale; then
    msg "web/dist is older than web/src — rebuilding web before embedding…"
    (cd "$WEB_DIR" && npm run build)
  fi
  if [ -d "$WEB_DIR/dist" ]; then
    rm -rf "$EMBED_DIR"
    cp -R "$WEB_DIR/dist" "$EMBED_DIR"
  fi
  msg "building boss -> $BIN"
  mkdir -p "$(dirname "$BIN")"
  if [ -d "$EMBED_DIR" ]; then
    (cd "$ROOT_DIR/center" && go build -o "$BIN.new" .)
  else
    (cd "$ROOT_DIR/center" && go build -tags pwa_dev -o "$BIN.new" .)
  fi
  # write-to-.new + mv 同时绕开 Go 对 fat Mach-O 的覆盖限制。
  mv -f "$BIN.new" "$BIN"
  rsync -a --delete --exclude 'node_modules' --exclude 'src' --exclude '_*' \
    "$ROOT_DIR/EYE/" "$(dirname "$BIN")/EYE/"
}

proj_build() {
  msg "building web (prod bundle)…"
  (cd "$WEB_DIR" && npm run build)
  msg "syncing dist into boss embed…"
  rm -rf "$EMBED_DIR"
  cp -R "$WEB_DIR/dist" "$EMBED_DIR"
  build_boss
}

proj_dev_build() {
  build_boss
}

proj_run() {
  OPENBOSS_PORT="$PORT" "$BIN" serve
}

proj_health() {
  curl -sf -m 5 "http://127.0.0.1:$PORT/api/state" >/dev/null 2>&1
}

proj_dev_run() {
  # 内网 Vite（前端 dev server）挂成边车：复用/自动重拉/停栈一起收。
  kit_sidecar vite "cd '$WEB_DIR' && WEB_PORT='$VITE_PORT' OPENBOSS_PORT='$PORT' exec ./node_modules/.bin/vite --strictPort"
  OPENBOSS_PORT="$PORT" OPENBOSS_VITE_URL="http://127.0.0.1:$VITE_PORT" "$BIN" serve --dev
}

proj_dev_health() {
  proj_health && curl -sf -m 5 "http://127.0.0.1:$VITE_PORT/" >/dev/null 2>&1
}

# 上一代 alive.sh 用的是二进制自带守护（up.pid）：不先收掉它，端口清理之后
# 它会把 serve 再拉起来抢端口。迁移稳定后可删这段。
proj_stop_first() {
  legacy="$(read_pidfile "$STATE_DIR/up.pid")"
  if [ -n "$legacy" ]; then
    stop_pid_group "$legacy" "legacy supervisor"
    rm -f "$STATE_DIR/up.pid"
  fi
}

proj_service_pause() {
  [ -x "$BIN" ] && "$BIN" service stop --quiet 2>/dev/null || true
}

# ===========================================================================
# 三、release
# ===========================================================================

RELEASE_REPO="woohahahaaa/openboss-releases"
INSTALL_MIRROR="$RELEASE_REPO"
RELEASE_PLATFORMS="darwin-universal windows-amd64 linux-amd64 linux-arm64"
RELEASE_PLATFORM_NOTE="macOS universal / Windows x64 / Linux x64+arm64"

INSTALL_EXTRA_DIR="EYE"
INSTALL_DESKTOP=1
INSTALL_SHELL_DESC="OpenBoss 控制台"
INSTALL_HEALTH_PATH="/api/state"
INSTALL_PIN_PORT_SUBCMD=1

proj_version() {
  grep -o 'Version = "[^"]*"' "$ROOT_DIR/center/internal/app/app.go" | head -1 | sed 's/Version = "//;s/"//'
}

proj_bump_version() {
  node "$ROOT_DIR/scripts/bump-center-version.mjs" --patch
}

proj_build_web() {
  msg "building web ($VERSION) …"
  (cd "$WEB_DIR" && npm run build)
  rm -rf "$EMBED_DIR"
  cp -R "$WEB_DIR/dist" "$EMBED_DIR"
}

proj_stage() {
  platform="$1"
  dir="$2"
  case "$platform" in
    darwin-universal)
      kit_go_universal "$ROOT_DIR/center" "$dir/openboss"
      "$KIT_DIR/shell/macapp/build.sh" "$ROOT_DIR" "$dir"
      ;;
    windows-amd64)
      kit_go_build "$ROOT_DIR/center" windows amd64 "$dir/openboss.exe"
      "$KIT_DIR/shell/winapp/build.sh" "$ROOT_DIR" "$dir/$APP_NAME"
      ;;
    linux-amd64)
      kit_go_build "$ROOT_DIR/center" linux amd64 "$dir/openboss"
      ;;
    linux-arm64)
      kit_go_build "$ROOT_DIR/center" linux arm64 "$dir/openboss"
      ;;
  esac
  rsync -a --exclude 'node_modules' --exclude 'src' --exclude '_*' \
    "$ROOT_DIR/EYE/" "$dir/EYE/"
}

proj_asset() {
  case "$1" in
    darwin-universal) printf '%s\n' "openboss-darwin-universal.tar.gz" ;;
    windows-amd64)    printf '%s\n' "openboss-windows-amd64.zip" ;;
    linux-amd64)      printf '%s\n' "openboss-linux-amd64.tar.gz" ;;
    linux-arm64)      printf '%s\n' "openboss-linux-arm64.tar.gz" ;;
  esac
}
