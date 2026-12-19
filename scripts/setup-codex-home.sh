#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CODEX_HOME_DIR="${HOME}/.codex-dark-factory"
PROXY_URL="http://127.0.0.1:8080/v1"
MODEL_NAME="qwen2.5-14b"
AUTH_MODE="proxy"
REASONING_EFFORT=""
DISABLE_SHELL="0"
TOOL_TIMEOUT_SEC="600"
SOURCE_AUTH="${HOME}/.codex/auth.json"
MCP_SCRIPT="${ROOT_DIR}/factory/src/dark-factory-mcp.mjs"
MCP_ARGS=()
TRUST_DIRS=()

usage() {
  cat <<'EOF'
Usage: setup-codex-home.sh [options]

Idempotently configures an isolated Codex home directory for Dark Factory BAND seats.

Options:
  --codex-home <dir>        Target CODEX_HOME directory (default: $HOME/.codex-dark-factory)
  --auth-mode <mode>        proxy | subscription (default: proxy)
  --proxy-url <url>         Local LLM proxy base URL (default: http://127.0.0.1:8080/v1)
  --model <name>            Default model name (default: qwen2.5-14b)
  --reasoning-effort <lvl>  Optional model_reasoning_effort (e.g. low|medium|high)
  --disable-shell           Disable built-in shell_tool in Codex [features]
  --tool-timeout-sec <sec>  Codex MCP tool_timeout_sec (default: 600)
  --source-auth <path>      Source auth.json for subscription mode (default: $HOME/.codex/auth.json)
  --mcp-script <path>       Path to dark-factory-mcp.mjs (default: <repo>/factory/src/dark-factory-mcp.mjs)
  --mcp-arg <arg>           Extra CLI argument appended to dark-factory-mcp.mjs (repeatable)
  --trust-dir <path>        Project directory to mark trusted (repeatable)
  -h, --help                Show this help message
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
    --auth-mode)
      [[ $# -ge 2 ]] || { echo "Error: --auth-mode requires a value" >&2; exit 2; }
      AUTH_MODE="$2"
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
    --reasoning-effort)
      [[ $# -ge 2 ]] || { echo "Error: --reasoning-effort requires a value" >&2; exit 2; }
      REASONING_EFFORT="$2"
      shift 2
      ;;
    --disable-shell)
      DISABLE_SHELL="1"
      shift 1
      ;;
    --tool-timeout-sec)
      [[ $# -ge 2 ]] || { echo "Error: --tool-timeout-sec requires a value" >&2; exit 2; }
      TOOL_TIMEOUT_SEC="$2"
      shift 2
      ;;
    --source-auth)
      [[ $# -ge 2 ]] || { echo "Error: --source-auth requires a value" >&2; exit 2; }
      SOURCE_AUTH="$2"
      shift 2
      ;;
    --mcp-script)
      [[ $# -ge 2 ]] || { echo "Error: --mcp-script requires a value" >&2; exit 2; }
      MCP_SCRIPT="$2"
      shift 2
      ;;
    --mcp-arg)
      [[ $# -ge 2 ]] || { echo "Error: --mcp-arg requires a value" >&2; exit 2; }
      MCP_ARGS+=("$2")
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

case "$AUTH_MODE" in
  proxy|subscription) ;;
  *) echo "Error: --auth-mode must be 'proxy' or 'subscription' (got: $AUTH_MODE)" >&2; exit 2 ;;
esac

mkdir -p "$CODEX_HOME_DIR"

if [[ "$AUTH_MODE" == "subscription" ]]; then
  if [[ ! -f "$SOURCE_AUTH" ]]; then
    echo "Error: --auth-mode subscription requires auth.json at: $SOURCE_AUTH" >&2
    exit 1
  fi
  TMP_AUTH="$(mktemp "${CODEX_HOME_DIR}/.auth.json.tmp.XXXXXX")"
  cp "$SOURCE_AUTH" "$TMP_AUTH"
  chmod 0600 "$TMP_AUTH"
  mv -f "$TMP_AUTH" "${CODEX_HOME_DIR}/auth.json"
fi

TMP_CONFIG="$(mktemp "${CODEX_HOME_DIR}/.config.toml.tmp.XXXXXX")"
trap 'rm -f "$TMP_CONFIG"' EXIT

{
  printf '# Managed by scripts/setup-codex-home.sh (isolated Dark Factory CODEX_HOME)\n'
  if [[ "$AUTH_MODE" == "proxy" ]]; then
    printf 'model_provider = "factory"\n'
  fi
  printf 'model = "%s"\n' "$(toml_escape "$MODEL_NAME")"
  if [[ -n "$REASONING_EFFORT" ]]; then
    printf 'model_reasoning_effort = "%s"\n' "$(toml_escape "$REASONING_EFFORT")"
  fi
  printf 'approval_policy = "never"\n'
  if [[ "$AUTH_MODE" == "proxy" ]]; then
    printf '\n'
    printf '[model_providers.factory]\n'
    printf 'name = "Dark Factory Proxy"\n'
    printf 'base_url = "%s"\n' "$(toml_escape "$PROXY_URL")"
    printf 'wire_api = "responses"\n'
  fi
  if [[ "$DISABLE_SHELL" == "1" ]]; then
    printf '\n'
    printf '[features]\n'
    printf 'shell_tool = false\n'
  fi
  printf '\n'
  printf '[mcp_servers.factory]\n'
  printf 'command = "node"\n'
  printf 'args = ["%s"' "$(toml_escape "$MCP_SCRIPT")"
  if [[ ${#MCP_ARGS[@]} -gt 0 ]]; then
    for arg in "${MCP_ARGS[@]}"; do
      printf ', "%s"' "$(toml_escape "$arg")"
    done
  fi
  printf ']\n'
  printf 'env_vars = ["DF_SEAT_ROLE", "DF_STRICT_ROLES"]\n'
  printf 'startup_timeout_sec = 30\n'
  printf 'tool_timeout_sec = %s\n' "$TOOL_TIMEOUT_SEC"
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
