#!/usr/bin/env bash
# Start the Drive stack and our service in production mode, and wait until
# Drive routes the md extension to our service.
set -euo pipefail
# shellcheck source=common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

mkdir -p "$RUN_DIR" "$(dirname "$BIN")"
export DOCKER_USER="$(id -u):$(id -g)"

if ! docker image inspect "$DRIVE_IMAGE" > /dev/null 2>&1; then
  echo "== build the Drive image =="
  "$SCRIPT_DIR/fetch-drive.sh"
  BUILDX_BUILDER=default docker build --network=host \
    --target backend-development \
    --build-arg "DOCKER_USER=$DOCKER_USER" \
    -t "$DRIVE_IMAGE" "$E2E_DRIVE_SRC"
fi

echo "== start the containers =="
# The fuse-overlayfs driver sometimes fails a container create with
# "symlink /proc/mounts ...: file exists". A retry clears it.
attempt=0
SERVICES=()
if [ -n "${WITH_UI:-}" ]; then
  "$SCRIPT_DIR/build-frontend.sh"
else
  SERVICES=(postgresql redis rustfs createbuckets app-dev celery-dev)
fi
until "${COMPOSE[@]}" up -d --no-build --wait "${SERVICES[@]}"; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 5 ]; then
    echo "docker compose up failed $attempt times" >&2
    exit 1
  fi
  sleep 3
done

echo "== migrate =="
"${COMPOSE[@]}" exec -T app-dev python manage.py migrate --noinput

if [ -z "${SKIP_WEB_BUILD:-}" ]; then
  echo "== build the web page =="
  (cd "$ROOT_DIR/web" && { [ -d node_modules ] || npm ci; } && npm run build)
fi
echo "== build the service =="
(cd "$ROOT_DIR" && go build -tags webdist -o "$BIN" ./cmd/blocknote-wopi)

if [ -f "$PID_FILE" ] && is_our_process "$(cat "$PID_FILE")"; then
  kill "$(cat "$PID_FILE")"
  for _ in $(seq 1 20); do
    kill -0 "$(cat "$PID_FILE")" 2> /dev/null || break
    sleep 0.5
  done
fi

echo "== start the service on :8090 =="
(
  set -a
  # shellcheck disable=SC1091
  . "$E2E_DIR/env/blocknote.env.dist"
  BLOCKNOTE_WOPI_PROOF_KEY_PATH="${BLOCKNOTE_WOPI_PROOF_KEY_PATH:-$WORK_DIR/proof-key.pem}"
  set +a
  exec "$BIN"
) > "$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"

ready=
for _ in $(seq 1 60); do
  if curl -sf "$SERVICE_URL/healthz" > /dev/null; then ready=1; break; fi
  sleep 0.5
done
[ -n "$ready" ] || { echo "the service does not answer; see $LOG_FILE" >&2; exit 1; }

echo "== load the discovery in Drive =="
"${COMPOSE[@]}" exec -T app-dev python manage.py trigger_wopi_configuration
CHECK='import sys
from django.core.cache import cache
c = cache.get("wopi_configuration") or {}
sys.exit(0 if "md" in c.get("extensions", {}) else 1)'
routed=
for _ in $(seq 1 60); do
  if "${COMPOSE[@]}" exec -T app-dev python manage.py shell -c "$CHECK" > /dev/null 2>&1; then
    routed=1; break
  fi
  sleep 1
done
[ -n "$routed" ] || { echo "Drive did not load the discovery; see $LOG_FILE" >&2; exit 1; }
echo "== ready: Drive $DRIVE_URL, editor $SERVICE_URL =="
