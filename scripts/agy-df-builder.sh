#!/usr/bin/env bash
set -euo pipefail
unset PYTHONHOME PYTHONPATH LD_LIBRARY_PATH
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/seat-homes.sh
source "${SCRIPT_DIR}/lib/seat-homes.sh"
df_load_seat_homes

export DF_SEAT_ROLE="${DF_SEAT_ROLE:-builder}"
export DF_STRICT_ROLES="${DF_STRICT_ROLES:-1}"
export PATH="${HOME}/.local/share/mise/shims:${HOME}/.local/share/mise/command-wrappers/bin:${HOME}/.local/bin:${PATH}"

AGY_GEMINI_DIR="${DF_AGY_GEMINI_DIR:-${HOME}/.gemini-df-builder}"
AGY_BIN="${DF_AGY_BIN:-$(command -v agy || true)}"
if [[ -z "$AGY_BIN" && -x "${HOME}/.local/share/mise/installs/antigravity-cli/latest/agy" ]]; then
  AGY_BIN="${HOME}/.local/share/mise/installs/antigravity-cli/latest/agy"
fi
if [[ -z "$AGY_BIN" || ! -x "$AGY_BIN" ]]; then
  echo "Error: agy binary not found" >&2
  exit 127
fi

exec_args=()
for arg in "$@"; do
  [[ -n "$arg" ]] && exec_args+=("$arg")
done

exec "$AGY_BIN" acp \
  --stdio \
  --sandbox \
  --dangerously-skip-permissions \
  --include-default-customizations=false \
  --gemini-dir "$AGY_GEMINI_DIR" \
  --app-data-dir "antigravity-cli" \
  "${exec_args[@]}"
