#!/usr/bin/env bash
set -euo pipefail
unset PYTHONHOME PYTHONPATH LD_LIBRARY_PATH
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/seat-homes.sh
source "${SCRIPT_DIR}/lib/seat-homes.sh"
df_load_seat_homes

if [[ "${DF_SEAT_ROLE:-}" == "optimizer" ]]; then
  export CODEX_HOME="${DF_OPTIMIZER_CODEX_HOME:-${DF_CHATGPT_CODEX_HOME:-$HOME/.codex-df-optimizer}}"
else
  export CODEX_HOME="${DF_CHATGPT_CODEX_HOME:-$HOME/.codex-df-chatgpt}"
fi
export DF_STRICT_ROLES="${DF_STRICT_ROLES:-1}"
export PATH="${HOME}/.local/share/mise/command-wrappers/bin:${HOME}/.local/share/mise/shims:${HOME}/.local/bin:${PATH}"

if [[ -z "${DF_SEAT_ROLE:-}" ]]; then
  case "$(basename "$PWD")" in
    coordinator) export DF_SEAT_ROLE="coordinator" ;;
    worktrees|stage-*-builder) export DF_SEAT_ROLE="builder" ;;
    auditor|stage-*) export DF_SEAT_ROLE="spec-auditor" ;;
    verifier) export DF_SEAT_ROLE="verifier" ;;
  esac
fi

exec_args=()
for arg in "$@"; do
  [[ -n "$arg" ]] && exec_args+=("$arg")
done

CODEX_BIN="$(command -v codex || true)"
if [[ -z "$CODEX_BIN" ]]; then
  echo "Error: codex binary not found in PATH" >&2
  exit 127
fi

if [[ "${DF_SEAT_ROLE:-}" == "coordinator" || "${DF_SEAT_ROLE:-}" == "spec-auditor" || "${DF_SEAT_ROLE:-}" == "verifier" ]]; then
  exec_args=(-c "features.shell_tool=false" "${exec_args[@]}")
fi

exec "$CODEX_BIN" "${exec_args[@]}"
