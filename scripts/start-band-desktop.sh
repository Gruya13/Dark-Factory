#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export WEBKIT_DISABLE_DMABUF_RENDERER=1
exec "$ROOT_DIR/bin/jam-amd64.AppImage" "$@"
