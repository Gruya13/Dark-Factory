#!/usr/bin/env bash
set -euo pipefail
export CODEX_HOME="${DF_CODEX_HOME:-$HOME/.codex-dark-factory}"
if [[ -z "${DF_SEAT_ROLE:-}" ]]; then
  case "$(basename "$PWD")" in
    coordinator) export DF_SEAT_ROLE="coordinator" ;;
    worktrees|stage-*-builder) export DF_SEAT_ROLE="builder" ;;
    auditor) export DF_SEAT_ROLE="spec-auditor" ;;
    verifier) export DF_SEAT_ROLE="verifier" ;;
  esac
fi
exec_args=()
for arg in "$@"; do
  [[ -n "$arg" ]] && exec_args+=("$arg")
done
exec codex "${exec_args[@]}"
