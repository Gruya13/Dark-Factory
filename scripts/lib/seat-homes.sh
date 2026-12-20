#!/usr/bin/env bash
# Shared helper for Dark Factory seat wrappers.
#
# The launcher writes <run-root>/scratch/seat-homes.env with the Codex, ChatGPT
# Codex and Antigravity home directories for that run. A seat's spawn cwd is
# inside <run-root>/scratch, so the wrapper walks up to the run root and loads
# the file. Explicit DF_* variables still win (useful for manual probes).

df_find_seat_homes() {
  local dir="${PWD:-}"
  local parent
  [[ -n "$dir" ]] || return 1
  for _ in 1 2 3 4 5 6; do
    if [[ -f "${dir}/scratch/seat-homes.env" ]]; then
      printf '%s\n' "${dir}/scratch/seat-homes.env"
      return 0
    fi
    parent="$(dirname "$dir")"
    [[ "$parent" == "$dir" ]] && break
    dir="$parent"
  done
  return 1
}

df_load_seat_homes() {
  local file
  local old_codex="${DF_CODEX_HOME:-}"
  local old_chatgpt="${DF_CHATGPT_CODEX_HOME:-}"
  local old_optimizer="${DF_OPTIMIZER_CODEX_HOME:-}"
  local old_agy="${DF_AGY_GEMINI_DIR:-}"
  file="$(df_find_seat_homes)" || return 0
  # shellcheck disable=SC1090
  source "$file"
  # An explicitly supplied environment variable is an operator override.
  [[ -n "$old_codex" ]] && DF_CODEX_HOME="$old_codex"
  [[ -n "$old_chatgpt" ]] && DF_CHATGPT_CODEX_HOME="$old_chatgpt"
  [[ -n "$old_optimizer" ]] && DF_OPTIMIZER_CODEX_HOME="$old_optimizer"
  [[ -n "$old_agy" ]] && DF_AGY_GEMINI_DIR="$old_agy"
  export DF_CODEX_HOME="${DF_CODEX_HOME:-}"
  export DF_CHATGPT_CODEX_HOME="${DF_CHATGPT_CODEX_HOME:-}"
  export DF_OPTIMIZER_CODEX_HOME="${DF_OPTIMIZER_CODEX_HOME:-}"
  export DF_AGY_GEMINI_DIR="${DF_AGY_GEMINI_DIR:-}"
  return 0
}
