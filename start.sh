#!/usr/bin/env sh
# start.sh — Launch OpenBoss in PRODUCTION mode.
#
# Builds the web front-end (web/dist), builds/installs the central Go binary,
# starts the central service on a dynamic loopback port, then serves the built
# UI on the fixed web port (default 18006) via Vite preview. Vite proxies /api/*
# to central's dynamic port, so the browser talks to a single origin.
#
# Usage:
#   ./start.sh          # build frontend + start backend + serve UI, wait for health
#   ./start.sh --status # show pid / port / logs
#   ./start.sh --stop   # stop the UI server (backend managed separately)
#
# Ports:
#   WEB_PORT   fixed UI port        (default 18006)
#   backend    dynamic loopback port (written to ~/.openboss/port; openboss-EYE+proxy read it)

set -eu

ROOT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$ROOT_DIR"

WEB_PORT="${WEB_PORT:-18006}"
WEB_LOG="/tmp/openboss-web.log"
WEB_PID_FILE="/tmp/openboss-web.pid"
CENTRAL_LOG="/tmp/openboss.log"
CENTRAL_PID_FILE="/tmp/openboss-central.pid"
API_PORT_FILE="$HOME/.openboss/port"

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "[start] missing tool: $1" >&2
    exit 1
  }
}

wait_port() {
  i=0
  while [ "$i" -lt "$2" ]; do
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1 && return 0
    i=$((i + 1))
    sleep 1
  done
  return 1
}

read_api_port() {
  if [ -f "$API_PORT_FILE" ]; then
    tr -d '[:space:]' < "$API_PORT_FILE"
  else
    echo ""
  fi
}

start_ui() {
  echo "[start] serving web UI on port $WEB_PORT (vite preview)..."
  (
    cd web
    OPENBOSS_PORT="$(read_api_port)" nohup ./node_modules/.bin/vite preview \
      --outDir dist >"$WEB_LOG" 2>&1 &
    echo $! > "$WEB_PID_FILE"
  )
  sleep 1
}

do_start() {
  need go
  need node
  need lsof
  need curl

  if lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "[start] port $WEB_PORT is occupied; killing leftover UI server..."
    lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN -t 2>/dev/null | while read -r p; do
      kill "$p" 2>/dev/null || true
    done
    sleep 1
  fi

  # Clear stale central supervisors. Every previous start.sh/start-dev.sh run
  # left a respawn loop behind; if several loops outlive central at once, a
  # restart makes them all spawn ./bin/boss serve simultaneously. The first
  # instance binds the configured port, the rest fall back to random dynamic
  # ports, and ~/.openboss/port ends up pointing somewhere the Vite proxy is not
  # listening. Kill every loop and every central before starting fresh.
  pkill -f 'sh .*bin/boss serve' 2>/dev/null || true
  pkill -f 'bin/boss serve' 2>/dev/null || true
  rm -f "$CENTRAL_PID_FILE" "$WEB_PID_FILE"
  sleep 1

  echo "[start] building frontend (production bundle)..."
  (cd web && npm run build)

  echo "[start] building central binary..."
  (cd central && go build -o ../bin/boss .)

  echo "[start] starting central service (dynamic port)..."
  # Supervisor loop respawns central on exit so the /api/admin/restart handler
  # can bounce the process without manual intervention. The supervisor itself
  # runs under nohup so it survives this script exiting.
  nohup sh -c '
    while :; do
        "$@" >> '"$CENTRAL_LOG"' 2>&1 || true
        echo "[start] central exited; restarting in 1s" >> '"$CENTRAL_LOG"'
        sleep 1
      done
  ' sh ./bin/boss serve >/dev/null 2>&1 &
  echo $! > "$CENTRAL_PID_FILE"

  echo "[start] waiting for central API..."
  i=0
  while [ "$i" -lt 30 ]; do
    api_port="$(read_api_port)"
    if [ -n "$api_port" ] && curl -sf "http://127.0.0.1:$api_port/api/state" >/dev/null 2>&1; then
      break
    fi
    i=$((i + 1))
    sleep 1
  done
  api_port="$(read_api_port)"
  if [ -z "$api_port" ]; then
    echo "[start] central API not ready; see /tmp/openboss.log" >&2
    exit 1
  fi
  echo "[start] central API on port $api_port"

  start_ui

  wait_port "$WEB_PORT" 30 || {
    echo "[start] web UI not listening on $WEB_PORT; see $WEB_LOG" >&2
    exit 1
  }

  health=$(curl -sS "http://127.0.0.1:$WEB_PORT/api/state" 2>/dev/null || echo unreachable)
  echo "[start] backend health: ${health:0:60}"

  LAN_IF=$(route -n get default 2>/dev/null | awk '/interface:/{print $2}')
  LAN=$(ipconfig getifaddr "$LAN_IF" 2>/dev/null || true)
  echo "[start] OpenBoss ready (production): http://127.0.0.1:$WEB_PORT"
  [ -n "$LAN" ] && echo "[start] LAN access:  http://$LAN:$WEB_PORT"
}

do_status() {
  echo "-- web UI (port $WEB_PORT) --"
  web_pid="$(lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
  if [ -n "$web_pid" ]; then
    echo "  pid: $web_pid"
    echo "$web_pid" > "$WEB_PID_FILE"
  else
    echo "  not running"
  fi
  echo "-- central supervisor --"
  if [ -f "$CENTRAL_PID_FILE" ] && kill -0 "$(cat "$CENTRAL_PID_FILE")" 2>/dev/null; then
    echo "  pid: $(cat "$CENTRAL_PID_FILE")"
  else
    echo "  not running"
  fi
  echo "-- central --"
  api_port="$(read_api_port)"
  echo "  api port: ${api_port:-unknown}"
  if [ -n "$api_port" ]; then
    curl -sf "http://127.0.0.1:$api_port/api/state" >/dev/null 2>&1 && echo "  status: running" || echo "  status: stopped"
  else
    echo "  status: stopped"
  fi
}

do_stop() {
  if [ -f "$CENTRAL_PID_FILE" ]; then
    sup_pid="$(cat "$CENTRAL_PID_FILE")"
    kill "$sup_pid" 2>/dev/null || true
    rm -f "$CENTRAL_PID_FILE"
  fi
  api_port="$(read_api_port)"
  if [ -n "$api_port" ]; then
    pids="$(lsof -nP -iTCP:"$api_port" -sTCP:LISTEN -t 2>/dev/null)"
    if [ -n "$pids" ]; then
      kill $pids 2>/dev/null || true
      echo "[start] stopped central"
    fi
  fi
  web_pid="$(lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
  if [ -n "$web_pid" ]; then
    kill "$web_pid" 2>/dev/null || true
    rm -f "$WEB_PID_FILE"
    echo "[start] stopped web UI server"
  else
    echo "[start] web UI server not running"
  fi
}

case "${1:-start}" in
  --status|status) do_status ;;
  --stop|stop)     do_stop ;;
  start|"")        do_start ;;
  *)
    echo "Usage: $0 [start|--status|--stop]" >&2
    exit 2
    ;;
esac
