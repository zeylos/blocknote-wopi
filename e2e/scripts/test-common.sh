#!/usr/bin/env bash
# Test of is_our_process: it must accept our binary and refuse any other process. It touches no container.
set -euo pipefail
# shellcheck source=common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

SLEEP="$(command -v sleep)"
"$SLEEP" 30 &
pid=$!
trap 'kill "$pid" 2> /dev/null || true' EXIT

BIN="$SLEEP"
is_our_process "$pid" || { echo "FAIL: a process of the binary is refused" >&2; exit 1; }
BIN="$WORK_DIR/bin/blocknote-wopi"
! is_our_process "$pid" || { echo "FAIL: another process is accepted" >&2; exit 1; }
! is_our_process 999999999 || { echo "FAIL: a missing process is accepted" >&2; exit 1; }
echo "ok"
