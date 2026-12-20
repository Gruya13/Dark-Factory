#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
GEMINI_DIR="${HOME}/.gemini-df-builder"
SOURCE_GEMINI_DIR="${HOME}/.gemini"
MODEL_LABEL="Gemini 4 Neon (High)"
MCP_SCRIPT="${ROOT_DIR}/factory/src/dark-factory-mcp.mjs"
RUN_ROOT=""
SPEC_DIR=""
SPEC_MANIFEST=""
TRACK=""
HARNESS_ROOT=""
HARNESS_PYTHON=""
SCAFFOLD_DIR=""
SEAT_ROLE="builder"
INSTRUCTIONS_FILE=""
STRICT_ROLES="0"
ALLOW_INLINE_SPEC="0"
ENABLE_OPTIMIZER="0"
MAX_STAGES=""
TRUST_DIRS=()

usage() {
  cat <<'EOF'
Usage: setup-agy-home.sh [options]

Idempotently configures an isolated Antigravity (--gemini-dir) home for Dark Factory BAND seats.

Options:
  --gemini-dir <dir>         Target isolated Gemini home (default: $HOME/.gemini-df-builder)
  --source-gemini-dir <dir>  Source Gemini home for auth symlinks (default: $HOME/.gemini)
  --model-label <label>      Default UI/settings model label (default: Gemini 4 Neon (High))
  --mcp-script <path>        Path to dark-factory-mcp.mjs
  --run-root <path>          Active factory run root directory
  --spec-dir <path>          Optional specification directory
  --spec-manifest <path>     Optional locked spec manifest.json path
  --track <name>             Optional track name
  --harness-root <path>      Optional harness repository root
  --harness-python <path>    Optional harness python interpreter
  --scaffold-dir <path>      Optional scaffold directory
  --seat-role <role>         DF_SEAT_ROLE for factory MCP server (default: builder)
  --instructions-file <path> Optional mandate/instructions markdown copied to config/GEMINI.md
  --strict-roles             Enforce strict role fail-closed mode on factory MCP
  --allow-inline-spec        Explicitly allow ad-hoc inline spec_text without a manifest
  --max-stages <n>           Maximum configured stages for the run (1..4)
  --trust-dir <path>         Trusted workspace directory (repeatable)
  -h, --help                 Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --gemini-dir)
      [[ $# -ge 2 ]] || { echo "Error: --gemini-dir requires a value" >&2; exit 2; }
      GEMINI_DIR="$2"; shift 2 ;;
    --source-gemini-dir)
      [[ $# -ge 2 ]] || { echo "Error: --source-gemini-dir requires a value" >&2; exit 2; }
      SOURCE_GEMINI_DIR="$2"; shift 2 ;;
    --model-label)
      [[ $# -ge 2 ]] || { echo "Error: --model-label requires a value" >&2; exit 2; }
      MODEL_LABEL="$2"; shift 2 ;;
    --mcp-script)
      [[ $# -ge 2 ]] || { echo "Error: --mcp-script requires a value" >&2; exit 2; }
      MCP_SCRIPT="$2"; shift 2 ;;
    --run-root)
      [[ $# -ge 2 ]] || { echo "Error: --run-root requires a value" >&2; exit 2; }
      RUN_ROOT="$2"; shift 2 ;;
    --spec-dir)
      [[ $# -ge 2 ]] || { echo "Error: --spec-dir requires a value" >&2; exit 2; }
      SPEC_DIR="$2"; shift 2 ;;
    --spec-manifest)
      [[ $# -ge 2 ]] || { echo "Error: --spec-manifest requires a value" >&2; exit 2; }
      SPEC_MANIFEST="$2"; shift 2 ;;
    --track)
      [[ $# -ge 2 ]] || { echo "Error: --track requires a value" >&2; exit 2; }
      TRACK="$2"; shift 2 ;;
    --harness-root)
      [[ $# -ge 2 ]] || { echo "Error: --harness-root requires a value" >&2; exit 2; }
      HARNESS_ROOT="$2"; shift 2 ;;
    --harness-python)
      [[ $# -ge 2 ]] || { echo "Error: --harness-python requires a value" >&2; exit 2; }
      HARNESS_PYTHON="$2"; shift 2 ;;
    --scaffold-dir)
      [[ $# -ge 2 ]] || { echo "Error: --scaffold-dir requires a value" >&2; exit 2; }
      SCAFFOLD_DIR="$2"; shift 2 ;;
    --seat-role)
      [[ $# -ge 2 ]] || { echo "Error: --seat-role requires a value" >&2; exit 2; }
      SEAT_ROLE="$2"; shift 2 ;;
    --instructions-file)
      [[ $# -ge 2 ]] || { echo "Error: --instructions-file requires a value" >&2; exit 2; }
      INSTRUCTIONS_FILE="$2"; shift 2 ;;
    --strict-roles)
      STRICT_ROLES="1"; shift 1 ;;
    --allow-inline-spec)
      ALLOW_INLINE_SPEC="1"; shift 1 ;;
    --enable-optimizer)
      ENABLE_OPTIMIZER="1"; shift 1 ;;
    --max-stages)
      [[ $# -ge 2 ]] || { echo "Error: --max-stages requires a value" >&2; exit 2; }
      MAX_STAGES="$2"; shift 2 ;;
    --trust-dir)
      [[ $# -ge 2 ]] || { echo "Error: --trust-dir requires a value" >&2; exit 2; }
      TRUST_DIRS+=("$2"); shift 2 ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      usage >&2
      exit 2 ;;
  esac
done

mkdir -p \
  "${GEMINI_DIR}/config" \
  "${GEMINI_DIR}/antigravity-cli" \
  "${GEMINI_DIR}/antigravity/conversations"

touch "${GEMINI_DIR}/config/.migrated"

for f in oauth_creds.json google_accounts.json state.json installation_id; do
  if [[ -e "${SOURCE_GEMINI_DIR}/${f}" ]]; then
    ln -sfn "${SOURCE_GEMINI_DIR}/${f}" "${GEMINI_DIR}/${f}"
  fi
done

if [[ -n "$INSTRUCTIONS_FILE" ]]; then
  if [[ ! -f "$INSTRUCTIONS_FILE" ]]; then
    echo "Error: --instructions-file not found: $INSTRUCTIONS_FILE" >&2
    exit 1
  fi
  cp "$INSTRUCTIONS_FILE" "${GEMINI_DIR}/config/GEMINI.md"
  chmod 0644 "${GEMINI_DIR}/config/GEMINI.md"
else
  rm -f "${GEMINI_DIR}/config/GEMINI.md"
fi

TRUST_JSON="$(printf '%s\n' "${TRUST_DIRS[@]:-}")"
python3 - "$GEMINI_DIR" "$MODEL_LABEL" "$MCP_SCRIPT" "$RUN_ROOT" "$SPEC_DIR" "$SPEC_MANIFEST" "$TRACK" "$HARNESS_ROOT" "$HARNESS_PYTHON" "$SCAFFOLD_DIR" "$SEAT_ROLE" "$STRICT_ROLES" "$ALLOW_INLINE_SPEC" "$ENABLE_OPTIMIZER" "$MAX_STAGES" "$TRUST_JSON" <<'PY'
import json
import pathlib
import sys

(
    gemini_dir,
    model_label,
    mcp_script,
    run_root,
    spec_dir,
    spec_manifest,
    track,
    harness_root,
    harness_python,
    scaffold_dir,
    seat_role,
    strict_roles,
    allow_inline_spec,
    enable_optimizer,
    max_stages,
    trust_raw,
) = sys.argv[1:17]

root = pathlib.Path(gemini_dir)
args = [mcp_script]
if run_root:
    args.extend(["--run-root", run_root])
if spec_dir:
    args.extend(["--spec-dir", spec_dir])
if spec_manifest:
    args.extend(["--spec-manifest", spec_manifest])
if track:
    args.extend(["--track", track])
if harness_root:
    args.extend(["--harness-root", harness_root])
if harness_python:
    args.extend(["--harness-python", harness_python])
if scaffold_dir:
    args.extend(["--scaffold-dir", scaffold_dir])
if max_stages:
    args.extend(["--max-stages", max_stages])
if strict_roles == "1":
    args.append("--strict-roles")
if allow_inline_spec == "1":
    args.append("--allow-inline-spec")
if enable_optimizer == "1":
    args.append("--enable-optimizer")

mcp_env = {
    "DF_SEAT_ROLE": seat_role,
}
if strict_roles == "1":
    mcp_env["DF_STRICT_ROLES"] = "1"
if spec_manifest:
    mcp_env["DF_SPEC_MANIFEST"] = spec_manifest
if allow_inline_spec == "1":
    mcp_env["DF_ALLOW_INLINE_SPEC"] = "1"
if enable_optimizer == "1":
    mcp_env["DF_ENABLE_OPTIMIZER"] = "1"

mcp_cfg = {
    "mcpServers": {
        "factory": {
            "command": "node",
            "args": args,
            "env": mcp_env,
        }
    }
}
(root / "config" / "mcp_config.json").write_text(
    json.dumps(mcp_cfg, indent=2) + "\n", encoding="utf-8"
)

trusted = []
seen = set()
for line in trust_raw.splitlines():
    d = line.strip()
    if d and d not in seen:
        seen.add(d)
        trusted.append(d)

settings = {
    "allowNonWorkspaceAccess": False,
    "artifactReviewPolicy": "agent-decides",
    "model": model_label,
    "pickerGrouping": "grouped",
    "toolPermission": "always-proceed",
    "trustedWorkspaces": trusted,
    "verbosity": "high",
}
(root / "antigravity-cli" / "settings.json").write_text(
    json.dumps(settings, indent=2) + "\n", encoding="utf-8"
)
PY

echo "Wrote isolated Antigravity config: ${GEMINI_DIR}/config/mcp_config.json"
