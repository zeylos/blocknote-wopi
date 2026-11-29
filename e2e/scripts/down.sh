#!/usr/bin/env bash
# Stop our service and remove the containers and volumes of the stack.
# The Drive image and the work directory stay.
set -euo pipefail
# shellcheck source=common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

if [ -f "$PID_FILE" ]; then
  pid="$(cat "$PID_FILE")"
  # The PID can belong to another process after a reboot. Stop it only when its command is our binary.
  if is_our_process "$pid"; then
    kill "$pid"
  else
    echo "down.sh: the PID $pid is not $BIN. It stays running." >&2
  fi
  rm -f "$PID_FILE"
fi
export DOCKER_USER="$(id -u):$(id -g)"
"${COMPOSE[@]}" down -v --remove-orphans
