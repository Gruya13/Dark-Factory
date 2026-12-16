#!/usr/bin/env bash
set -euo pipefail
unset PYTHONHOME PYTHONPATH LD_LIBRARY_PATH
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/seat-homes.sh
source "${SCRIPT_DIR}/lib/seat-homes.sh"
df_load_seat_homes
export CODEX_HOME="${DF_CODEX_HOME:-$HOME/.codex-dark-factory}"
export DF_STRICT_ROLES="${DF_STRICT_ROLES:-1}"
if [[ -z "${DF_SEAT_ROLE:-}" ]]; then
  case "$(basename "$PWD")" in
    coordinator) export DF_SEAT_ROLE="coordinator" ;;
    worktrees|stage-*-builder) export DF_SEAT_ROLE="builder" ;;
    auditor) export DF_SEAT_ROLE="spec-auditor" ;;
    verifier) export DF_SEAT_ROLE="verifier" ;;
  esac
fi
if [[ -f "${CODEX_HOME}/seat-models.env" ]]; then
  # shellcheck disable=SC1091
  source "${CODEX_HOME}/seat-models.env"
fi
exec_args=()
for arg in "$@"; do
  [[ -n "$arg" ]] && exec_args+=("$arg")
done
if [[ -n "${DF_SEAT_MODEL_A:-}" && ( "${DF_SEAT_ROLE:-}" == "coordinator" || "${DF_SEAT_ROLE:-}" == "builder" ) ]]; then
  exec_args=(-c "model_providers.factory.base_url=\"http://127.0.0.1:8080/model/${DF_SEAT_MODEL_A}/v1\"" "${exec_args[@]}")
elif [[ -n "${DF_SEAT_MODEL_AUDITOR:-${DF_SEAT_MODEL_A:-}}" && "${DF_SEAT_ROLE:-}" == "spec-auditor" ]]; then
  exec_args=(-c "model_providers.factory.base_url=\"http://127.0.0.1:8080/model/${DF_SEAT_MODEL_AUDITOR:-${DF_SEAT_MODEL_A}}/v1\"" "${exec_args[@]}")
elif [[ -n "${DF_SEAT_MODEL_B:-}" && "${DF_SEAT_ROLE:-}" == "verifier" ]]; then
  exec_args=(-c "model_providers.factory.base_url=\"http://127.0.0.1:8080/model/${DF_SEAT_MODEL_B}/v1\"" "${exec_args[@]}")
fi
if [[ "${DF_SEAT_ROLE:-}" == "coordinator" || "${DF_SEAT_ROLE:-}" == "spec-auditor" || "${DF_SEAT_ROLE:-}" == "verifier" ]]; then
  exec_args=(-c "features.shell_tool=false" "${exec_args[@]}")
fi
exec codex "${exec_args[@]}"
