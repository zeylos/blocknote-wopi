#!/usr/bin/env bash
# Put the Drive source in $E2E_DRIVE_SRC (default: e2e/.work/drive) at the pinned tag.
# Set DRIVE_LOCAL_SOURCE to a local clone to skip the network clone.
set -euo pipefail

DRIVE_REPO="https://github.com/suitenumerique/drive.git"
DRIVE_REF="v1.1.1"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
WORK_DIR="${E2E_WORK_DIR:-$E2E_DIR/.work}"
DEST="${E2E_DRIVE_SRC:-$WORK_DIR/drive}"

if [ -d "$DEST/.git" ]; then
  echo "fetch-drive: $DEST already present"
  exit 0
fi
mkdir -p "$(dirname "$DEST")"

if [ -n "${DRIVE_LOCAL_SOURCE:-}" ] && [ -d "$DRIVE_LOCAL_SOURCE/.git" ]; then
  echo "fetch-drive: copy $DRIVE_LOCAL_SOURCE"
  cp -r "$DRIVE_LOCAL_SOURCE" "$DEST"
  chmod -R u+w "$DEST"
  if git -C "$DEST" checkout "$DRIVE_REF" > /dev/null 2>&1; then
    exit 0
  fi
  echo "fetch-drive: the local copy has no tag $DRIVE_REF, use the network" >&2
  rm -rf "$DEST"
fi

git clone --branch "$DRIVE_REF" --depth 1 "$DRIVE_REPO" "$DEST"
