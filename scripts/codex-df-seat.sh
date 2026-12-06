#!/usr/bin/env bash
set -euo pipefail
export CODEX_HOME="${DF_CODEX_HOME:-$HOME/.codex-dark-factory}"
exec codex "$@"
