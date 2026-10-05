#!/usr/bin/env sh
# alive.sh — rebuild & restart the OpenBoss stack on ONE port.
#
# Center serves BOTH the PWA frontend and the /api + /eye backend on a single
# port (default 18799). In prod `boss serve` serves the embedded bundle; in dev
# it reverse-proxies the frontend to a Vite dev server (for HMR) that stays on
# an internal loopback port. Either way the browser and the EYE plugins talk to
# the same Center port, which Center writes to ~/.openboss/port.
#
# Usage:
#   ./alive.sh            rebuild web (prod bundle) + boss, serve UI on :18799
#   ./alive.sh dev        rebuilt boss + Vite dev server (HMR)
#   ./alive.sh --status   show state
#   ./alive.sh --stop     stop everything (no listener left)
#   ./alive.sh --port N   use N for everything and persist it to config.json
#
# Every run stops the previous stack first, so prod<->dev switching is just
# re-running this script; the entry URL (http://<host>:<port>/) never moves.
#
# One install location for every mode: the built binary is written to
# ~/.openboss/app/openboss with EYE/ synced next to it — the same path
# install.sh (curl) and the in-app 一键升级 use. So alive.sh / curl install /
# auto-upgrade overwrite each other in place, and running alive.sh after an
# upgrade swaps the installed version back to this local build.
#
# If the autostart service is installed (`boss service install`), every run
# pauses it first so the local stack owns the port; the unit file stays and the
# service returns at next login (restore now: `boss service start`).

set -eu

ROOT_DIR=$(cd "$(dirname "$0")" && pwd)
. "$ROOT_DIR/scripts/port.sh"

STATE_DIR="$HOME/.openboss"
# Shared install location (same as install.sh / self-update).
APP_DIR="${OPENBOSS_HOME:-$STATE_DIR}/app"
BIN="$APP_DIR/openboss"
WEB_DIR="$ROOT_DIR/web"
EMBED_DIR="$ROOT_DIR/center/internal/app/webui/dist"
LOG_FILE="$STATE_DIR/log/center.log"
WEB_DEV_LOG="/tmp/openboss-web-dev.log"
MODE_FILE="$STATE_DIR/web-mode"
WEB_SUP_PID_FILE="$STATE_DIR/web-supervisor.pid"
WEB_SUP_LOG="/tmp/openboss-web-supervisor.log"
# Vite only exists in dev, on an internal loopback port; the public port is
# always the Center port (API_PORT).
VITE_PORT=18006
API_PORT="$OPENBOSS_DEFAULT_PORT"

msg() { printf '[alive] %s\n' "$*"; }
die() { printf '[alive] %s\n' "$*" >&2; exit 1; }

center_ok() { curl -sf -m 5 "http://127.0.0.1:$API_PORT/api/state" >/dev/null 2>&1; }
vite_ok() { curl -sf -m 5 "http://127.0.0.1:$VITE_PORT/" >/dev/null 2>&1; }

read_pidfile() {
  if [ -f "$1" ]; then
    head -n 1 "$1" | tr -dc '0-9'
  fi
}

lock_pid() {
  if [ -f "$STATE_DIR/center.lock" ]; then
    sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$STATE_DIR/center.lock" | head -n 1
  fi
}

pid_alive() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  kill -0 "$1" 2>/dev/null
}

# lan_ip — best-effort LAN address for the ready message (macOS: the default
# route's interface first, then en0; Linux: hostname -I). Empty when none.
lan_ip() {
  if command -v ipconfig >/dev/null 2>&1; then
    iface=$(route -n get default 2>/dev/null | awk '/interface:/{print $2}')
    if [ -n "$iface" ]; then
      ip=$(ipconfig getifaddr "$iface" 2>/dev/null || true)
      [ -n "$ip" ] && { printf '%s' "$ip"; return 0; }
    fi
    ip=$(ipconfig getifaddr en0 2>/dev/null || true)
    [ -n "$ip" ] && { printf '%s' "$ip"; return 0; }
  fi
  if command -v hostname >/dev/null 2>&1; then
    ip=$(hostname -I 2>/dev/null | awk '{print $1}')
    [ -n "$ip" ] && { printf '%s' "$ip"; return 0; }
  fi
  return 0
}

# stop_pid <pid> <label> — SIGTERM with a 10s grace, then SIGKILL.
stop_pid() {
  pid="$1"
  label="$2"
  if ! pid_alive "$pid"; then
    msg "$label pid ${pid:-none} not running (stale record)"
    return 0
  fi
  kill "$pid" 2>/dev/null || true
  n=0
  while pid_alive "$pid" && [ "$n" -lt 50 ]; do
    sleep 0.2
    n=$((n + 1))
  done
  if pid_alive "$pid"; then
    kill -9 "$pid" 2>/dev/null || true
  fi
  msg "stopped $label pid $pid"
}

stop_stack() {
  # 0) Autostart service first: if it is running, its manager (launchd/systemd/
  #    Task Scheduler) would respawn serve the moment we kill it and the port
  #    would never free. --quiet keeps this silent when no service is
  #    installed/active; the pause message still prints when something stopped.
  if [ -x "$BIN" ]; then
    "$BIN" service stop --quiet 2>/dev/null || true
  fi
  # 1) legacy zombie: pre-refactor `alive.sh supervise` loop (start.sh is gone).
  old=$(read_pidfile /tmp/wogo-alive.pid)
  if [ -n "$old" ]; then
    stop_pid "$old" "legacy supervisor"
  fi
  pkill -f "$ROOT_DIR/alive.sh supervise" 2>/dev/null || true
  rm -f /tmp/wogo-alive.pid /tmp/wogo-alive.mode
  # 2) backend: supervisor first, else it would respawn the serve we kill.
  sup=$(read_pidfile "$STATE_DIR/up.pid")
  if [ -n "$sup" ]; then
    stop_pid "$sup" "supervisor"
    rm -f "$STATE_DIR/up.pid"
  fi
  center_pid=$(lock_pid)
  if [ -n "$center_pid" ]; then
    stop_pid "$center_pid" "backend"
  fi
  # Drop the stale handshake so a subsequent `boss up` cannot mistake some
  # other machine-level center (still answering the OLD port) for this stack
  # and skip starting on the newly chosen port.
  rm -f "$STATE_DIR/port"
  # 3) web supervisor first, else it would respawn the vite we kill next.
  web_sup=$(read_pidfile "$WEB_SUP_PID_FILE")
  if [ -n "$web_sup" ]; then
    stop_pid "$web_sup" "web supervisor"
  fi
  rm -f "$WEB_SUP_PID_FILE"
  pkill -f "$ROOT_DIR/alive.sh _web-supervise" 2>/dev/null || true
  # 4) web tier: any vite (dev) plus leftover start-dev revive loops.
  pkill -f "$WEB_DIR/node_modules/.bin/vite" 2>/dev/null || true
  pids=$(lsof -tnPiTCP:"$VITE_PORT" -sTCP:LISTEN 2>/dev/null || true)
  if [ -n "$pids" ]; then
    kill $pids 2>/dev/null || true
  fi
  pids=$(lsof -tnPiTCP:"$API_PORT" -sTCP:LISTEN 2>/dev/null || true)
  if [ -n "$pids" ]; then
    kill $pids 2>/dev/null || true
  fi
  n=0
  while lsof -tnPiTCP:"$VITE_PORT" -sTCP:LISTEN >/dev/null 2>&1 && [ "$n" -lt 20 ]; do
    sleep 0.5
    n=$((n + 1))
  done
}

# pin_port — fix the Center port in config.json (keeps other keys). This is the
# single write that makes the port authoritative for the next `boss serve`,
# which in turn writes the ~/.openboss/port handshake every EYE plugin reads.
pin_port() {
  python3 - "$STATE_DIR/config.json" "$API_PORT" <<'PY' || die "cannot pin port in config.json"
import json, os, sys
path, port = sys.argv[1], int(sys.argv[2])
try:
    with open(path) as f:
        cfg = json.load(f)
except Exception:
    cfg = {}
if cfg.get("port") != port:
    cfg["port"] = port
    with open(path, "w") as f:
        json.dump(cfg, f, ensure_ascii=False)
PY
}

build_web() {
  msg "building web (prod bundle)…"
  (cd "$WEB_DIR" && npm run build)
}

sync_embed() {
  msg "syncing dist into boss embed…"
  rm -rf "$EMBED_DIR"
  cp -R "$WEB_DIR/dist" "$EMBED_DIR"
}

# build_boss — go build into the shared install location (~/.openboss/app),
# the same path install.sh and the in-app upgrade use; EYE/ is synced next to
# the binary with the same pruning rules as the released packages. The
# write-to-.new + mv dance also sidesteps Go's refusal to overwrite the fat
# Mach-O a self-upgrade may have left there.
build_boss() {
  if [ ! -d "$EMBED_DIR" ] && [ -d "$WEB_DIR/dist" ]; then
    rm -rf "$EMBED_DIR"
    cp -R "$WEB_DIR/dist" "$EMBED_DIR"
  fi
  msg "building boss -> $BIN"
  mkdir -p "$APP_DIR"
  if [ -d "$EMBED_DIR" ]; then
    (cd "$ROOT_DIR/center" && go build -o "$BIN.new" .)
  else
    (cd "$ROOT_DIR/center" && go build -tags pwa_dev -o "$BIN.new" .)
  fi
  mv -f "$BIN.new" "$BIN"
  # 插件源在可执行文件旁边（<exeDir>/EYE），与发行包同一套裁剪规则。
  rsync -a --delete --exclude 'node_modules' --exclude 'src' --exclude '_*' \
    "$ROOT_DIR/EYE/" "$APP_DIR/EYE/"
}

# run_web dev — run the Vite dev server in the foreground. Deliberately no
# `exec`: the caller is the supervisor loop and must survive vite exiting.
# OPENBOSS_PORT is still exported so a direct :$VITE_PORT hit can proxy /api.
run_web() {
  cd "$WEB_DIR" || return 1
  WEB_PORT="$VITE_PORT" OPENBOSS_PORT="$API_PORT" \
    ./node_modules/.bin/vite --strictPort
}

# web_supervise <logfile> — long-lived daemon that keeps the Vite dev server
# answering on :$VITE_PORT. Without it a vite that dies for any reason stays
# dead until the next alive.sh run.
web_supervise() {
  log="$1"
  while :; do
    # `|| true` is load-bearing: alive.sh runs under `set -e`, and a crash
    # (SIGTERM → 143) would otherwise abort the supervisor instead of looping.
    run_web >>"$log" 2>&1 || true
    printf '%s  [supervisor] vite (dev) exited; restarting in 1s\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')"
    sleep 1
  done
}

# detach CMD... — hand over to a new session leader (Setsid) so the daemon
# outlives whoever started it: closing the terminal, Finder reclaiming the
# process group, or the caller's process tree being torn down. Same guarantee
# up_unix.go's applyDetach gives the backend supervisor. macOS ships no
# setsid(1); python3 is already required by pin_port.
detach() {
  exec python3 -c 'import os, sys
try:
    os.setsid()
except OSError:
    pass
os.execvp(sys.argv[1], sys.argv[1:])' "$@"
}

# start_web <logfile> — spawn the detached Vite supervisor and wait for it.
start_web() {
  log="$1"
  if pid_alive "$(read_pidfile "$WEB_SUP_PID_FILE")"; then
    msg "web supervisor already running (pid $(read_pidfile "$WEB_SUP_PID_FILE")) — reusing"
    return 0
  fi
  rm -f "$WEB_SUP_PID_FILE"
  msg "vite dev starting on :$VITE_PORT (log: $log)"
  (
    detach /bin/sh "$ROOT_DIR/alive.sh" _web-supervise "$log" \
      >>"$WEB_SUP_LOG" 2>&1 </dev/null &
    echo $! >"$WEB_SUP_PID_FILE"
  )
}

wait_vite() {
  n=0
  while [ "$n" -lt 30 ]; do
    if vite_ok; then
      return 0
    fi
    sleep 1
    n=$((n + 1))
  done
  die "vite dev server not healthy on :$VITE_PORT after 30s (log: $1)"
}

wait_center() {
  n=0
  while [ "$n" -lt 60 ]; do
    if center_ok; then
      return 0
    fi
    sleep 1
    n=$((n + 1))
  done
  die "center not healthy on :$API_PORT after 60s (log: $LOG_FILE)"
}

do_prod() {
  build_web
  sync_embed
  build_boss
  stop_stack
  pin_port
  msg "starting backend…"
  "$BIN" up
  wait_center
  printf 'prod\n' > "$MODE_FILE"
  msg "prod ready: UI http://127.0.0.1:$API_PORT/ · api :$API_PORT · log: $LOG_FILE"
  if [ -n "$LAN_IP" ]; then
    msg "lan ready:  UI http://$LAN_IP:$API_PORT/"
  fi
}

do_dev() {
  build_boss
  stop_stack
  pin_port
  # Vite must be up before Center starts proxying to it.
  start_web "$WEB_DEV_LOG"
  wait_vite "$WEB_DEV_LOG"
  msg "starting backend (dev, frontend proxied to :$VITE_PORT)…"
  OPENBOSS_VITE_URL="http://127.0.0.1:$VITE_PORT" "$BIN" up --dev
  wait_center
  printf 'dev\n' > "$MODE_FILE"
  msg "dev ready: UI http://127.0.0.1:$API_PORT/ · api :$API_PORT · vite :$VITE_PORT · log: $LOG_FILE"
  if [ -n "$LAN_IP" ]; then
    msg "lan ready:  UI http://$LAN_IP:$API_PORT/"
  fi
}

do_status() {
  msg "mode: $(cat "$MODE_FILE" 2>/dev/null || echo unknown)"
  if [ -x "$BIN" ]; then
    msg "binary: $BIN ($("$BIN" version 2>/dev/null || echo '?'))"
  else
    msg "binary: $BIN (missing — run ./alive.sh to build)"
  fi
  msg "center :$API_PORT listeners: $(lsof -tnPiTCP:"$API_PORT" -sTCP:LISTEN 2>/dev/null | tr '\n' ' ')"
  msg "vite   :$VITE_PORT listeners: $(lsof -tnPiTCP:"$VITE_PORT" -sTCP:LISTEN 2>/dev/null | tr '\n' ' ')"
  if center_ok; then
    msg "center: healthy on 127.0.0.1:$API_PORT"
  else
    msg "center: not answering on :$API_PORT"
  fi
  if vite_ok; then
    msg "vite: healthy on 127.0.0.1:$VITE_PORT"
  else
    msg "vite: not answering on :$VITE_PORT (expected in prod)"
  fi
  sup_pid=$(read_pidfile "$STATE_DIR/up.pid")
  if pid_alive "$sup_pid"; then
    msg "supervisor: pid $sup_pid (running)"
  else
    msg "supervisor: not running"
  fi
  web_sup_pid=$(read_pidfile "$WEB_SUP_PID_FILE")
  if pid_alive "$web_sup_pid"; then
    msg "web supervisor: pid $web_sup_pid (running, log: $WEB_SUP_LOG)"
  else
    msg "web supervisor: not running (log: $WEB_SUP_LOG)"
  fi
  if [ -x "$BIN" ]; then
    "$BIN" service status 2>/dev/null | while IFS= read -r line; do msg "$line"; done || true
  fi
  printf -- '---- last lines of %s ----\n' "$LOG_FILE"
  tail -n 10 "$LOG_FILE" 2>/dev/null || echo "(no log yet)"
}

do_stop() {
  stop_stack
  rm -f "$MODE_FILE"
  if lsof -tnPiTCP:"$API_PORT" -sTCP:LISTEN >/dev/null 2>&1 || lsof -tnPiTCP:"$VITE_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    msg "something still answers on :$API_PORT or :$VITE_PORT" >&2
    exit 1
  fi
  msg "stopped; no listener answers"
}

# Internal daemon re-entry: `alive.sh _web-supervise <logfile>`.
if [ "${1:-}" = "_web-supervise" ]; then
  web_supervise "${2:?_web-supervise requires a logfile}"
  exit 0
fi

# Parse `--port/-p` out of the args, then dispatch on the action.
ACTION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --port|-p)
      [ $# -ge 2 ] || die "--port needs a value"
      set_port_value "$2"
      OPENBOSS_PORT_GIVEN=1
      shift 2
      ;;
    --port=*)
      set_port_value "${1#--port=}"
      OPENBOSS_PORT_GIVEN=1
      shift
      ;;
    "")
      shift
      ;;
    *)
      if [ -z "$ACTION" ]; then
        ACTION="$1"
      fi
      shift
      ;;
  esac
done
if [ "$OPENBOSS_PORT_GIVEN" -eq 0 ]; then
  existing="$(read_config_port "$STATE_DIR/config.json")"
  if [ -n "$existing" ]; then
    OPENBOSS_PORT="$existing"
  fi
fi
API_PORT="$OPENBOSS_PORT"
# Keep the internal Vite port off the public Center port.
if [ "$API_PORT" = "$VITE_PORT" ]; then
  VITE_PORT=$((VITE_PORT + 1))
fi
LAN_IP="$(lan_ip || true)"

case "$ACTION" in
  ""|prod)
    do_prod
    ;;
  dev|--dev)
    do_dev
    ;;
  --status|status)
    do_status
    ;;
  --stop|stop)
    do_stop
    ;;
  *)
    echo "Usage: $0 [prod|dev] [--port N] | --status | --stop   (no arg = rebuild & start prod)" >&2
    exit 2
    ;;
esac
