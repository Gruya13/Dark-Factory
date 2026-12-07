#!/usr/bin/env bash
set -euo pipefail

CODEX_HOME_DIR="${HOME}/.codex-dark-factory"
PROXY_URL="http://127.0.0.1:8080/v1"
MODEL_NAME="qwen2.5-14b"
MCP_SCRIPT="/home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs"
TRUST_DIRS=()

usage() {
  cat <<'EOF'
Usage: setup-codex-home.sh [options]

Idempotently configures an isolated Codex home directory for Dark Factory BAND seats.

Options:
  --codex-home <dir>   Target CODEX_HOME directory (default: $HOME/.codex-dark-factory)
  --proxy-url <url>    Local LLM proxy base URL (default: http://127.0.0.1:8080/v1)
  --model <name>       Default model name (default: qwen2.5-14b)
  --mcp-script <path>  Path to dark-factory-mcp.mjs (default: /home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs)
  --trust-dir <path>   Project directory to mark trusted (repeatable)
  -h, --help           Show this help message
EOF
}

toml_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --codex-home)
      [[ $# -ge 2 ]] || { echo "Error: --codex-home requires a value" >&2; exit 2; }
      CODEX_HOME_DIR="$2"
      shift 2
      ;;
    --proxy-url)
      [[ $# -ge 2 ]] || { echo "Error: --proxy-url requires a value" >&2; exit 2; }
      PROXY_URL="$2"
      shift 2
      ;;
    --model)
      [[ $# -ge 2 ]] || { echo "Error: --model requires a value" >&2; exit 2; }
      MODEL_NAME="$2"
      shift 2
      ;;
    --mcp-script)
      [[ $# -ge 2 ]] || { echo "Error: --mcp-script requires a value" >&2; exit 2; }
      MCP_SCRIPT="$2"
      shift 2
      ;;
    --trust-dir)
      [[ $# -ge 2 ]] || { echo "Error: --trust-dir requires a value" >&2; exit 2; }
      TRUST_DIRS+=("$2")
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

mkdir -p "$CODEX_HOME_DIR"

TMP_CONFIG="$(mktemp "${CODEX_HOME_DIR}/.config.toml.tmp.XXXXXX")"
trap 'rm -f "$TMP_CONFIG"' EXIT

{
  printf '# Managed by scripts/setup-codex-home.sh (isolated Dark Factory CODEX_HOME)\n'
  printf 'model_provider = "factory"\n'
  printf 'model = "%s"\n' "$(toml_escape "$MODEL_NAME")"
  printf 'approval_policy = "never"\n'
  printf '\n'
  printf '[model_providers.factory]\n'
  printf 'name = "Dark Factory Proxy"\n'
  printf 'base_url = "%s"\n' "$(toml_escape "$PROXY_URL")"
  printf 'wire_api = "responses"\n'
  printf '\n'
  printf '[mcp_servers.factory]\n'
  printf 'command = "node"\n'
  printf 'args = ["%s"]\n' "$(toml_escape "$MCP_SCRIPT")"
  printf 'env_vars = ["DF_SEAT_ROLE"]\n'
  printf 'startup_timeout_sec = 30\n'
  printf 'tool_timeout_sec = 600\n'
  printf 'default_tools_approval_mode = "approve"\n'

  if [[ ${#TRUST_DIRS[@]} -gt 0 ]]; then
    declare -A seen_dirs=()
    for dir in "${TRUST_DIRS[@]}"; do
      [[ -n "$dir" ]] || continue
      if [[ -z "${seen_dirs[$dir]+x}" ]]; then
        seen_dirs["$dir"]=1
        printf '\n[projects."%s"]\n' "$(toml_escape "$dir")"
        printf 'trust_level = "trusted"\n'
      fi
    done
  fi
} > "$TMP_CONFIG"

chmod 0644 "$TMP_CONFIG"
mv -f "$TMP_CONFIG" "${CODEX_HOME_DIR}/config.toml"
trap - EXIT

echo "Wrote isolated Codex config: ${CODEX_HOME_DIR}/config.toml"
