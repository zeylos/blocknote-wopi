# Shared variables of the e2e scripts. Source this file.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$E2E_DIR/.." && pwd)"
WORK_DIR="${E2E_WORK_DIR:-$E2E_DIR/.work}"
RUN_DIR="$WORK_DIR/run"
PID_FILE="$RUN_DIR/blocknote-wopi.pid"
LOG_FILE="$RUN_DIR/blocknote-wopi.log"
BIN="$WORK_DIR/bin/blocknote-wopi"
export E2E_DRIVE_SRC="${E2E_DRIVE_SRC:-$WORK_DIR/drive}"
DRIVE_IMAGE="blocknote-wopi-e2e-drive:backend-development"
DRIVE_URL="${DRIVE_URL:-http://localhost:8071}"
SERVICE_URL="${SERVICE_URL:-http://localhost:8090}"
export E2E_WORK_DIR="$WORK_DIR"
COMPOSE=(docker compose -f "$E2E_DIR/compose.yaml" --profile ui)

# True when the process with this PID runs our binary. A PID file can name another process after a reboot.
is_our_process() {
  [ -r "/proc/$1/cmdline" ] && [ "$(tr '\0' '\n' < "/proc/$1/cmdline" | head -n 1)" = "$BIN" ]
}
