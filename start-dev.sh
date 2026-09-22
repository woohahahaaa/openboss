#!/usr/bin/env sh
# start-dev.sh — Launch OpenBoss in DEVELOPMENT mode (hot reload).
#
# Starts the center Go service on a dynamic loopback port and the Vite dev
# server (HMR) on the fixed web port (default 18006). Vite proxies /api/* to
# center's dynamic port, so the browser talks to a single origin.
#
# Usage:
#   ./start-dev.sh          # start backend + vite dev server, wait for ports
#   ./start-dev.sh --status # show pid / port / logs
#   ./start-dev.sh --stop   # stop both servers
#
# Ports:
#   WEB_PORT   fixed UI port        (default 18006)
#   backend    dynamic loopback port (written to ~/.openboss/port; openboss-EYE+proxy read it)

set -eu

ROOT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$ROOT_DIR"

WEB_PORT="${WEB_PORT:-18006}"
WEB_LOG="/tmp/openboss-web-dev.log"
WEB_PID_FILE="/tmp/openboss-web-dev.pid"
CENTER_LOG="/tmp/openboss.log"
CENTER_PID_FILE="/tmp/openboss-center.pid"
API_PORT_FILE="$HOME/.openboss/port"

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "[start-dev] missing tool: $1" >&2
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

do_start() {
  need go
  need node
  need lsof
  need curl

  if lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "[start-dev] port $WEB_PORT is occupied; killing leftover dev server..."
    lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN -t 2>/dev/null | while read -r p; do
      kill "$p" 2>/dev/null || true
    done
    sleep 1
  fi

  # Clear stale center supervisors. Every previous start.sh/start-dev.sh run
  # left a respawn loop behind; if several loops outlive center at once, a
  # restart makes them all spawn ./bin/boss serve simultaneously. The first
  # instance binds the configured port, the rest fall back to random dynamic
  # ports, and ~/.openboss/port ends up pointing somewhere the Vite proxy is not
  # listening. Kill every loop and every center before starting fresh.
  pkill -f 'sh .*bin/boss serve' 2>/dev/null || true
  pkill -f 'bin/boss serve' 2>/dev/null || true
  rm -f "$CENTER_PID_FILE" "$WEB_PID_FILE"
  sleep 1

  echo "[start-dev] building center binary..."
  (cd center && go build -o ../bin/boss .)

  echo "[start-dev] starting center service (dynamic port)..."
  # Supervisor loop respawns center on exit so the /api/admin/restart handler
  # can bounce the process without manual intervention. The supervisor itself
  # runs under nohup so it survives this script exiting.
  nohup sh -c '
    while :; do
        "$@" >> '"$CENTER_LOG"' 2>&1 || true
        echo "[start-dev] center exited; restarting in 1s" >> '"$CENTER_LOG"'
        sleep 1
      done
' sh ./bin/boss serve --dev >/dev/null 2>&1 &
  echo $! > "$CENTER_PID_FILE"

  echo "[start-dev] waiting for center API..."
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
    echo "[start-dev] center API not ready; see /tmp/openboss.log" >&2
    exit 1
  fi
  echo "[start-dev] center API on port $api_port"

  echo "[start-dev] launching Vite dev server (hot reload) on port $WEB_PORT..."
  # Vite supervisor loop, symmetric with the center supervisor above: if vite
  # is ever killed (OOM / stray signal / leftover-cleanup), it respawns instead
  # of silently leaving the UI (and the NAS 6060 proxy) dead.
  nohup sh -c '
    while :; do
        ( cd "$1" && OPENBOSS_PORT="$2" "$3" ) >> "$4" 2>&1 || true
        echo "[start-dev] vite exited; restarting in 1s" >> "$4"
        sleep 1
      done
  ' sh "$ROOT_DIR/web" "$api_port" "$ROOT_DIR/web/node_modules/.bin/vite" "$WEB_LOG" >/dev/null 2>&1 &
  echo $! > "$WEB_PID_FILE"
  sleep 1

  wait_port "$WEB_PORT" 30 || {
    echo "[start-dev] dev server not listening on $WEB_PORT; see $WEB_LOG" >&2
    exit 1
  }

  health=$(curl -sS "http://127.0.0.1:$WEB_PORT/api/state" 2>/dev/null || echo unreachable)
  echo "[start-dev] backend health: ${health:0:60}"

  LAN_IF=$(route -n get default 2>/dev/null | awk '/interface:/{print $2}')
  LAN=$(ipconfig getifaddr "$LAN_IF" 2>/dev/null || true)
  echo "[start-dev] OpenBoss dev ready: http://127.0.0.1:$WEB_PORT  (hot reload)"
  [ -n "$LAN" ] && echo "[start-dev] LAN access:  http://$LAN:$WEB_PORT"
}

do_status() {
  echo "-- vite dev (port $WEB_PORT) --"
  web_pid="$(lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
  if [ -n "$web_pid" ]; then
    echo "  pid: $web_pid"
    echo "$web_pid" > "$WEB_PID_FILE"
  else
    echo "  not running"
  fi
  echo "-- center supervisor --"
  if [ -f "$CENTER_PID_FILE" ] && kill -0 "$(cat "$CENTER_PID_FILE")" 2>/dev/null; then
    echo "  pid: $(cat "$CENTER_PID_FILE")"
  else
    echo "  not running"
  fi
  echo "-- center --"
  api_port="$(read_api_port)"
  echo "  api port: ${api_port:-unknown}"
  if [ -n "$api_port" ]; then
    curl -sf "http://127.0.0.1:$api_port/api/state" >/dev/null 2>&1 && echo "  status: running" || echo "  status: stopped"
  else
    echo "  status: stopped"
  fi
}

do_stop() {
  if [ -f "$CENTER_PID_FILE" ]; then
    sup_pid="$(cat "$CENTER_PID_FILE")"
    kill "$sup_pid" 2>/dev/null || true
    rm -f "$CENTER_PID_FILE"
  fi
  api_port="$(read_api_port)"
  if [ -n "$api_port" ]; then
    pids="$(lsof -nP -iTCP:"$api_port" -sTCP:LISTEN -t 2>/dev/null)"
    if [ -n "$pids" ]; then
      kill $pids 2>/dev/null || true
      echo "[start-dev] stopped center"
    fi
  fi
  web_pid="$(lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
  if [ -n "$web_pid" ]; then
    kill "$web_pid" 2>/dev/null || true
    rm -f "$WEB_PID_FILE"
    echo "[start-dev] stopped vite dev server"
  else
    echo "[start-dev] vite dev server not running"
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
