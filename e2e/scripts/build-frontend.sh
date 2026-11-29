#!/usr/bin/env bash
# Build the static export of the Drive web interface into $WORK_DIR/frontend-out
# and write the nginx configuration for port 3000. It needs 2 to 4 GB of memory.
set -euo pipefail
# shellcheck source=common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

OUT="$WORK_DIR/frontend-out"
if [ -f "$OUT/index.html" ] && [ -z "${FORCE:-}" ]; then
  echo "build-frontend: $OUT already built"
else
  "$SCRIPT_DIR/fetch-drive.sh"
  cd "$E2E_DRIVE_SRC/src/frontend"
  corepack enable > /dev/null 2>&1 || true
  yarn install --frozen-lockfile
  cd apps/drive
  NEXT_PUBLIC_API_ORIGIN="$DRIVE_URL" NODE_OPTIONS="--max-old-space-size=3072" yarn build
  rm -rf "$OUT"
  cp -r out "$OUT"
fi

# The Drive configuration listens on 8080 and 3000 on every interface. Only 3000 is free in the stack, and it must stay on the loopback address.
sed -e '/listen 8080;/d' -e 's/listen 3000;/listen 127.0.0.1:3000;/' "$E2E_DRIVE_SRC/src/frontend/apps/drive/conf/default.conf" > "$WORK_DIR/frontend.conf"
