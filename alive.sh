#!/usr/bin/env sh
# alive.sh — rebuild & restart the OpenBoss stack. Ports never change:
#   web UI : 18006 (vite preview in prod / vite dev in dev; /api/* proxied)
#            runs under a detached supervisor that restarts it if it dies
#   boss   : 18799 (pinned via ~/.openboss/config.json "port", loopback only)
#
# Usage:
#   ./alive.sh          rebuild web (prod bundle) + boss, serve UI on :18006
#   ./alive.sh dev      fresh vite dev server on :18006 + rebuilt boss
#   ./alive.sh --status show state
#   ./alive.sh --stop   stop everything (no listener left)
#
# Every run stops the previous stack first, so prod<->dev switching is just
# re-running this script; the entry URL (http://<host>:18006/) never moves.

set -eu

ROOT_DIR=$(cd "$(dirname "$0")" && pwd)
STATE_DIR="$HOME/.openboss"
BIN="$ROOT_DIR/bin/boss"
WEB_DIR="$ROOT_DIR/web"
EMBED_DIR="$ROOT_DIR/center/internal/app/webui/dist"
LOG_FILE="$STATE_DIR/log/center.log"
WEB_DEV_LOG="/tmp/openboss-web-dev.log"
WEB_PREVIEW_LOG="/tmp/openboss-web-preview.log"
MODE_FILE="$STATE_DIR/web-mode"
WEB_SUP_PID_FILE="$STATE_DIR/web-supervisor.pid"
WEB_SUP_LOG="/tmp/openboss-web-supervisor.log"
WEB_PORT=18006
API_PORT=18799

msg() { printf '[alive] %s\n' "$*"; }
die() { printf '[alive] %s\n' "$*" >&2; exit 1; }

web_ok() { curl -sf -m 5 "http://127.0.0.1:$WEB_PORT/api/state" >/dev/null 2>&1; }
api_ok() { curl -sf -m 5 "http://127.0.0.1:$API_PORT/api/state" >/dev/null 2>&1; }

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
  # 3) web supervisor first, else it would respawn the vite we kill next.
  web_sup=$(read_pidfile "$WEB_SUP_PID_FILE")
  if [ -n "$web_sup" ]; then
    stop_pid "$web_sup" "web supervisor"
  fi
  rm -f "$WEB_SUP_PID_FILE"
  pkill -f "$ROOT_DIR/alive.sh _web-supervise" 2>/dev/null || true
  # 4) web tier: any vite (dev/preview) plus leftover start-dev revive loops.
  pkill -f "$WEB_DIR/node_modules/.bin/vite" 2>/dev/null || true
  pids=$(lsof -tnPiTCP:"$WEB_PORT" -sTCP:LISTEN 2>/dev/null || true)
  if [ -n "$pids" ]; then
    kill $pids 2>/dev/null || true
  fi
  n=0
  while lsof -tnPiTCP:"$WEB_PORT" -sTCP:LISTEN >/dev/null 2>&1 && [ "$n" -lt 20 ]; do
    sleep 0.5
    n=$((n + 1))
  done
}

# pin_port — fix the boss API port at 18799 in config.json (keeps other keys).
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

# build_boss — go build; embed the prod dist when we have one, else build the
# pwa_dev variant so `alive.sh dev` also works before any prod build exists.
build_boss() {
  if [ ! -d "$EMBED_DIR" ] && [ -d "$WEB_DIR/dist" ]; then
    rm -rf "$EMBED_DIR"
    cp -R "$WEB_DIR/dist" "$EMBED_DIR"
  fi
  msg "building boss…"
  if [ -d "$EMBED_DIR" ]; then
    (cd "$ROOT_DIR/center" && go build -o "$BIN" .)
  else
    (cd "$ROOT_DIR/center" && go build -tags pwa_dev -o "$BIN" .)
  fi
}

# run_web <preview|dev> — run the vite tier in the foreground. Deliberately
# no `exec`: the caller is the supervisor loop and must survive vite exiting.
run_web() {
  kind="$1"
  cd "$WEB_DIR" || return 1
  if [ "$kind" = "preview" ]; then
    WEB_PORT="$WEB_PORT" OPENBOSS_PORT="$API_PORT" \
      ./node_modules/.bin/vite preview --strictPort
  else
    WEB_PORT="$WEB_PORT" OPENBOSS_PORT="$API_PORT" \
      ./node_modules/.bin/vite --strictPort
  fi
}

# web_supervise <kind> <logfile> — long-lived daemon that keeps the web tier
# answering on :$WEB_PORT. This is the web-tier counterpart of `boss up
# --supervise`: without it a vite that dies for any reason stays dead until the
# next alive.sh run, and the browser keeps rendering the PWA-cached shell while
# every /api/* call fails ("Center API 不可达").
web_supervise() {
  kind="$1"
  log="$2"
  while :; do
    # `|| true` is load-bearing: alive.sh runs under `set -e`, and a crash
    # (SIGTERM → 143) would otherwise abort the supervisor instead of looping.
    run_web "$kind" >>"$log" 2>&1 || true
    printf '%s  [supervisor] vite (%s) exited; restarting in 1s\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')" "$kind"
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

# start_web <preview|dev> <logfile> — spawn the detached web supervisor and
# wait for the tier to answer. Idempotent: an already-running supervisor for
# the same kind is reused instead of racing it for :$WEB_PORT (--strictPort
# would make the loser crash-loop).
start_web() {
  kind="$1"
  log="$2"
  if pid_alive "$(read_pidfile "$WEB_SUP_PID_FILE")"; then
    msg "web supervisor already running (pid $(read_pidfile "$WEB_SUP_PID_FILE")) — reusing"
    return 0
  fi
  rm -f "$WEB_SUP_PID_FILE"
  msg "web ($kind) starting on :$WEB_PORT (log: $log)"
  (
    detach /bin/sh "$ROOT_DIR/alive.sh" _web-supervise "$kind" "$log" \
      >>"$WEB_SUP_LOG" 2>&1 </dev/null &
    echo $! >"$WEB_SUP_PID_FILE"
  )
}

wait_web() {
  n=0
  while [ "$n" -lt 30 ]; do
    if web_ok; then
      return 0
    fi
    sleep 1
    n=$((n + 1))
  done
  die "web tier not healthy on :$WEB_PORT after 30s (log: $1)"
}

do_prod() {
  build_web
  sync_embed
  build_boss
  stop_stack
  pin_port
  msg "starting backend…"
  "$BIN" up
  start_web preview "$WEB_PREVIEW_LOG"
  wait_web "$WEB_PREVIEW_LOG"
  printf 'prod\n' > "$MODE_FILE"
  msg "prod ready: UI http://127.0.0.1:$WEB_PORT/ · api :$API_PORT · log: $LOG_FILE"
}

do_dev() {
  build_boss
  stop_stack
  pin_port
  msg "starting backend (dev)…"
  "$BIN" up --dev
  start_web dev "$WEB_DEV_LOG"
  wait_web "$WEB_DEV_LOG"
  printf 'dev\n' > "$MODE_FILE"
  msg "dev ready: UI http://127.0.0.1:$WEB_PORT/ · api :$API_PORT · log: $LOG_FILE"
}

do_status() {
  msg "mode: $(cat "$MODE_FILE" 2>/dev/null || echo unknown)"
  msg "web  :$WEB_PORT listeners: $(lsof -tnPiTCP:"$WEB_PORT" -sTCP:LISTEN 2>/dev/null | tr '\n' ' ')"
  msg "boss :$API_PORT listeners: $(lsof -tnPiTCP:"$API_PORT" -sTCP:LISTEN 2>/dev/null | tr '\n' ' ')"
  if web_ok; then
    msg "web: healthy on 127.0.0.1:$WEB_PORT"
  else
    msg "web: not answering on :$WEB_PORT"
  fi
  if api_ok; then
    msg "backend: healthy on 127.0.0.1:$API_PORT"
  else
    msg "backend: not answering on :$API_PORT"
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
  printf -- '---- last lines of %s ----\n' "$LOG_FILE"
  tail -n 10 "$LOG_FILE" 2>/dev/null || echo "(no log yet)"
}

do_stop() {
  stop_stack
  rm -f "$MODE_FILE"
  if lsof -tnPiTCP:"$WEB_PORT" -sTCP:LISTEN >/dev/null 2>&1 || lsof -tnPiTCP:"$API_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    msg "something still answers on :$WEB_PORT or :$API_PORT" >&2
    exit 1
  fi
  msg "stopped; no listener answers"
}

case "${1:-}" in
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
  _web-supervise)
    web_supervise "${2:?_web-supervise requires a kind}" "${3:?_web-supervise requires a logfile}"
    ;;
  *)
    echo "Usage: $0 [prod|dev] | --status | --stop   (no arg = rebuild & start prod)" >&2
    exit 2
    ;;
esac
