#!/usr/bin/env sh
# alive.sh — ensure the OpenBoss (wogo) backend is running, idempotently.
#
# Backend startup and supervision (respawn 1s after a crash, every output
# including panics into ~/.openboss/log/center.log) now live in `boss up`.
# This script is a thin shim: it finds (or builds) bin/boss, delegates to
# `boss up`, and keeps --status / --stop for inspection and teardown. The
# keepalive loop that used to live here was retired with start.sh.
#
# Usage:
#   ./alive.sh              bring the PROD backend up via `boss up` (idempotent)
#   ./alive.sh --status     show binary/handshake/supervisor/backend state
#   ./alive.sh --stop       stop the supervisor, then the backend (no listener left)
#
# Dev flow removed: start-dev.sh is gone. Run vite yourself and use
# `bin/boss up --dev` when you need the dev backend.

set -eu

ROOT_DIR=$(cd "$(dirname "$0")" && pwd)
STATE_DIR="$HOME/.openboss"
BIN="$ROOT_DIR/bin/boss"
LOG_FILE="$STATE_DIR/log/center.log"

msg() { printf '[alive] %s\n' "$*"; }

read_port() {
  if [ -f "$STATE_DIR/port" ]; then
    tr -d '[:space:]' <"$STATE_DIR/port"
  fi
}

# backend_up probes the same handshake `boss up` uses: port file + /api/state.
backend_up() {
  port=$(read_port)
  [ -n "$port" ] || return 1
  curl -sf -m 5 "http://127.0.0.1:$port/api/state" >/dev/null 2>&1
}

# read_pidfile <path> — first line, digits only (empty when absent/garbage).
read_pidfile() {
  if [ -f "$1" ]; then
    head -n 1 "$1" | tr -dc '0-9'
  fi
}

# lock_pid — serve PID from ~/.openboss/center.lock ({"nonce":…,"pid":N,…}).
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

# stop_pid <pid> <label> — SIGTERM with a 10s grace (same window boss up
# uses), then SIGKILL. A pid that is already gone counts as success.
stop_pid() {
  pid="$1"
  label="$2"
  if ! pid_alive "$pid"; then
    msg "$label pid $pid not running (stale record)"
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

# ensure_bin builds bin/boss on first use, mirroring the Makefile target.
ensure_bin() {
  if [ -x "$BIN" ]; then
    return 0
  fi
  msg "bin/boss missing; building via 'make build'"
  (cd "$ROOT_DIR" && make build)
}

do_up() {
  ensure_bin
  cd "$ROOT_DIR"
  # `boss up` is idempotent and blocks until the backend is healthy (60s
  # cap). A nonzero exit means it could not get there; it already printed
  # the log path on stderr, so just propagate the failure.
  "$BIN" up
  msg "backend is up; log: $LOG_FILE"
}

do_status() {
  if [ -x "$BIN" ]; then
    msg "binary: $BIN"
  else
    msg "binary: $BIN (missing; run ./alive.sh to build)"
  fi
  port=$(read_port)
  msg "handshake: ${port:-<none>} ($STATE_DIR/port)"
  sup_pid=$(read_pidfile "$STATE_DIR/up.pid")
  if pid_alive "$sup_pid"; then
    msg "supervisor: pid $sup_pid (running)"
  else
    msg "supervisor: not running"
  fi
  if backend_up; then
    msg "backend: healthy on 127.0.0.1:$(read_port)"
  else
    msg "backend: not responding"
  fi
  printf -- '---- last lines of %s ----\n' "$LOG_FILE"
  tail -n 15 "$LOG_FILE" 2>/dev/null || echo "(no log yet)"
}

do_stop() {
  # Supervisor first, then serve: otherwise the supervisor would respawn the
  # serve we are about to kill.
  sup_pid=$(read_pidfile "$STATE_DIR/up.pid")
  if [ -n "$sup_pid" ]; then
    stop_pid "$sup_pid" "supervisor"
    rm -f "$STATE_DIR/up.pid"
  else
    msg "supervisor not running (no $STATE_DIR/up.pid)"
  fi
  center_pid=$(lock_pid)
  if [ -n "$center_pid" ]; then
    stop_pid "$center_pid" "backend (center.lock pid)"
  else
    msg "backend not running (no pid in $STATE_DIR/center.lock)"
  fi
  if backend_up; then
    msg "backend still answering on 127.0.0.1:$(read_port); something else is respawning it" >&2
    exit 1
  fi
  msg "stopped; no listener answers on 127.0.0.1"
}

case "${1:-}" in
  ""|prod)
    do_up
    ;;
  dev|--dev)
    msg "dev flow was removed with start-dev.sh; run vite directly and use 'bin/boss up --dev' for the backend" >&2
    exit 2
    ;;
  --status|status)
    do_status
    ;;
  --stop|stop)
    do_stop
    ;;
  *)
    echo "Usage: $0 [prod] | --status | --stop   (no arg = bring prod backend up)" >&2
    exit 2
    ;;
esac
