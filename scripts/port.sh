# scripts/port.sh — single source of truth for the Center port.
#
# Center serves BOTH the PWA frontend and the /api + /eye backend on one port.
# The default is 18799; `--port N` / `-p N` overrides it. Whenever Center
# starts it writes the port it actually bound to ~/.openboss/port, and every
# EYE plugin reads that file at startup — so a port change propagates by
# restarting the host agent, no plugin reinstall.
#
# Both alive.sh (runtime) and pack.sh (build-time default) source this file so
# the flag name, validation and default can never drift.

OPENBOSS_DEFAULT_PORT=18799

# OPENBOSS_PORT         chosen port (default or overridden)
# OPENBOSS_PORT_GIVEN   1 when the user passed --port/-p, else 0
OPENBOSS_PORT="$OPENBOSS_DEFAULT_PORT"
OPENBOSS_PORT_GIVEN=0

# set_port_value <value> — validate one port and assign OPENBOSS_PORT.
set_port_value() {
  case "$1" in
    ''|*[!0-9]*)
      echo "[port] invalid port: $1 (want an integer)" >&2
      exit 2
      ;;
  esac
  if [ "$1" -lt 1024 ] || [ "$1" -gt 65535 ]; then
    echo "[port] port out of range 1024-65535: $1" >&2
    exit 2
  fi
  OPENBOSS_PORT="$1"
}

# read_config_port <config.json> — print the "port" stored in a Center config
# file, or nothing when absent/invalid. Lets a no-flag run reuse the port the
# user already chose instead of snapping back to the default.
read_config_port() {
  [ -f "$1" ] || return 0
  python3 - "$1" <<'PY'
import json, sys
try:
    with open(sys.argv[1]) as f:
        cfg = json.load(f)
except Exception:
    sys.exit(0)
p = cfg.get("port")
if isinstance(p, int) and 1024 <= p <= 65535:
    print(p)
PY
}
