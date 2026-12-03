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
  mkdir -p "$(dirname "$EMBED_DIR")"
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

# 发布到源码仓库本身（开源仓库）。安装器与 README 就在这个仓库的 main 分支
# （release 时渲染回根目录并随发布提交），因此不再需要独立的镜像仓库。
RELEASE_REPO="woohahahaaa/openboss"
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
  node "$ROOT_DIR/scripts/bump-center-version.mjs" --release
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

# proj_stage_expected <平台> — 该平台归档里必须存在的顶层条目（名字不含空格）。
# release 打包前逐个断言「在、且非空」，并直接拿这份清单打包（不 glob）：少
# 一个就中止发布，不会像 macOS 那次（lipo 输出写错路径被删）静默发出没有后端
# 二进制的包，一连好几个版本没人发现。
proj_stage_expected() {
  case "$1" in
    darwin-universal) printf '%s\n' openboss EYE OpenBoss.app ;;
    windows-amd64)    printf '%s\n' openboss.exe EYE "$APP_NAME" ;;
    linux-amd64)      printf '%s\n' openboss EYE ;;
    linux-arm64)      printf '%s\n' openboss EYE ;;
  esac
}

# proj_stage_check <平台> <目录> — 本机平台才真跑一次产物：二进制能起来、
# `version` 子命令答得上话，才算这个包是可用的。跨平台产物跑不了（清单断言
# 兜着），所以只认本机。
proj_stage_check() {
  case "$1" in
    darwin-universal) [ "$(uname -s)" = Darwin ] || return 0; exe=openboss ;;
    linux-amd64)      [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || return 0; exe=openboss ;;
    linux-arm64)      [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = aarch64 ] || return 0; exe=openboss ;;
    *) return 0 ;;
  esac
  msg "smoke: $2/$exe version"
  "$2/$exe" version >/dev/null || die "staged $exe 跑不起来：$2/$exe version 失败"
}

proj_asset() {
  case "$1" in
    darwin-universal) printf '%s\n' "openboss-darwin-universal.tar.gz" ;;
    windows-amd64)    printf '%s\n' "openboss-windows-amd64.zip" ;;
    linux-amd64)      printf '%s\n' "openboss-linux-amd64.tar.gz" ;;
    linux-arm64)      printf '%s\n' "openboss-linux-arm64.tar.gz" ;;
  esac
}

# proj_release_notes_extra — 发布说明的项目附加段（接在标准安装命令之后）。
proj_release_notes_extra() {
  printf '本版变更：\n'
  printf '  - 内部调试界面（Session Sheet / Debug Console / 逻辑拓扑 / 配对支持 / 测试记录 / 会话详情弹窗）只在 dev 构建显示，正式版不再出现。\n'
  printf '  - 设置页「提示语」更名为「提醒文案」；节点相关措辞由「扫描」改为「加载」（节点定义已随构建内置）。\n'
  printf '  - 停在 1.14.0 或更早的机器，自动更新查的是旧仓库，请按上面的命令重装一次。\n'
}
