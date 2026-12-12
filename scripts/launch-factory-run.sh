#!/usr/bin/env bash
set -euo pipefail

# One-command autonomous run launcher for Proof-Gated Dark Factory.
# Supports two presets:
#   - 3-frontier (default): Coordinator & Verifier on Codex/DeepSeek proxy,
#       Builder on Antigravity ACP (gemini-4-hydrogen-high),
#       Spec-Auditor on Codex/OpenAI subscription (gpt-6.2-sol, effort high).
#   - proxy-only: All 4 seats on Codex proxy (--model-a / --model-b).

ROOT_DIR="/home/gru/Projects/Dark-Factory"
RUN_ID=""
TRACK="toy"
SPEC_DIR=""
SPEC_DIR_SET="0"
SCAFFOLD_DIR=""
HARNESS_ROOT="${ROOT_DIR}/arena/tlv-buildathon-2026"
HARNESS_PYTHON=""
HARNESS_PYTHON_SET="0"
UPSTREAMS_FILE="${ROOT_DIR}/factory/upstreams.json"
CODEX_HOME_DIR="${HOME}/.codex-dark-factory"
CHATGPT_CODEX_HOME="${HOME}/.codex-df-chatgpt"
AGY_GEMINI_DIR="${HOME}/.gemini-df-builder"
PROXY_URL="http://127.0.0.1:8080/v1"
PRESET="proxy-only"
MODEL_A=""
MODEL_B=""
BUILDER_MODEL="gemini-4-hydrogen"
BUILDER_MANDATE_MODEL="gemini-4-hydrogen-high"
AUDITOR_MODEL="gpt-6.2-sol"
AUDITOR_EFFORT="high"
ROOM_TITLE=""
STAGE_LIST="1 2 3 4"
SEAT_PREFIX=""
OWNER_HANDLE="grujovic.igor89"
DRY_RUN="0"
PREPARE_ONLY="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id) RUN_ID="$2"; shift 2 ;;
    --track) TRACK="$2"; shift 2 ;;
    --spec-dir) SPEC_DIR="$2"; SPEC_DIR_SET="1"; shift 2 ;;
    --scaffold-dir) SCAFFOLD_DIR="$2"; shift 2 ;;
    --harness-root) HARNESS_ROOT="$2"; shift 2 ;;
    --harness-python) HARNESS_PYTHON="$2"; HARNESS_PYTHON_SET="1"; shift 2 ;;
    --upstreams) UPSTREAMS_FILE="$2"; shift 2 ;;
    --codex-home) CODEX_HOME_DIR="$2"; shift 2 ;;
    --chatgpt-codex-home) CHATGPT_CODEX_HOME="$2"; shift 2 ;;
    --agy-gemini-dir) AGY_GEMINI_DIR="$2"; shift 2 ;;
    --proxy-url) PROXY_URL="$2"; shift 2 ;;
    --preset) PRESET="$2"; shift 2 ;;
    --model-a) MODEL_A="$2"; shift 2 ;;
    --model-b) MODEL_B="$2"; shift 2 ;;
    --builder-model) BUILDER_MODEL="$2"; shift 2 ;;
    --auditor-model) AUDITOR_MODEL="$2"; shift 2 ;;
    --auditor-effort) AUDITOR_EFFORT="$2"; shift 2 ;;
    --room-title) ROOM_TITLE="$2"; shift 2 ;;
    --stages) STAGE_LIST="$2"; shift 2 ;;
    --seat-prefix) SEAT_PREFIX="$2"; shift 2 ;;
    --owner) OWNER_HANDLE="$2"; shift 2 ;;
    --dry-run) DRY_RUN="1"; shift 1 ;;
    --prepare-only) PREPARE_ONLY="1"; shift 1 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$PRESET" in
  3-frontier|proxy-only) ;;
  *) echo "Error: --preset must be '3-frontier' or 'proxy-only' (got: $PRESET)" >&2; exit 2 ;;
esac

if [[ "$HARNESS_PYTHON_SET" == "0" ]]; then
  HARNESS_PYTHON="${HARNESS_ROOT}/.venv/bin/python"
fi

MAX_STAGES="0"
for s in $STAGE_LIST; do
  if [[ "$s" =~ ^[0-9]+$ ]] && (( s > MAX_STAGES )); then
    MAX_STAGES="$s"
  fi
done
if (( MAX_STAGES < 1 )); then
  MAX_STAGES="4"
fi

if [[ -n "$TRACK" ]]; then
  EXPECTED_CHALLENGE_DIR="${HARNESS_ROOT}/challenges/${TRACK}"
  EXPECTED_SPEC_DIR="${EXPECTED_CHALLENGE_DIR}/spec"
  if [[ ! -d "$EXPECTED_CHALLENGE_DIR" || ! -d "$EXPECTED_SPEC_DIR" ]]; then
    echo "SPEC_TRACK_MISMATCH: challenge or spec directory missing for track '${TRACK}' under '${HARNESS_ROOT}/challenges/${TRACK}/spec'" >&2
    exit 2
  fi
  if [[ "$SPEC_DIR_SET" == "0" ]]; then
    SPEC_DIR="$EXPECTED_SPEC_DIR"
  else
    if [[ -z "$SPEC_DIR" || ! -d "$SPEC_DIR" ]]; then
      echo "SPEC_TRACK_MISMATCH: --spec-dir '${SPEC_DIR}' does not match track '${TRACK}' (${EXPECTED_SPEC_DIR})" >&2
      exit 2
    fi
    REAL_SPEC="$(realpath "$SPEC_DIR")"
    REAL_EXPECTED="$(realpath "$EXPECTED_SPEC_DIR")"
    if [[ "$REAL_SPEC" != "$REAL_EXPECTED" ]]; then
      echo "SPEC_TRACK_MISMATCH: --spec-dir '${REAL_SPEC}' does not match track '${TRACK}' spec '${REAL_EXPECTED}'" >&2
      exit 2
    fi
  fi
else
  if [[ "$SPEC_DIR_SET" == "1" && -n "$SPEC_DIR" && ! -d "$SPEC_DIR" ]]; then
    echo "Error: --spec-dir directory not found: $SPEC_DIR" >&2
    exit 2
  fi
fi

if [[ "$PRESET" == "3-frontier" ]]; then
  MODEL_A="${MODEL_A:-deepseek-flash}"
  MODEL_B="${MODEL_B:-deepseek-flash-verifier}"
  SEAT_PREFIX="${SEAT_PREFIX:-df14}"
else
  MODEL_A="${MODEL_A:-qwen2.5-14b}"
  MODEL_B="${MODEL_B:-qwen2.5-7b}"
  SEAT_PREFIX="${SEAT_PREFIX:-df}"
fi

if [[ -z "$RUN_ID" ]]; then
  RUN_ID="${TRACK:-run}-$(date +%Y%m%d-%H%M%S)"
fi
if [[ -z "$ROOM_TITLE" ]]; then
  ROOM_TITLE="Dark Factory — ${RUN_ID}"
fi

RUN_ROOT="${ROOT_DIR}/runs/${RUN_ID}"
RESULT_DIR="${RUN_ROOT}/result"
SCRATCH_DIR="${RUN_ROOT}/scratch"

if [[ -e "$RUN_ROOT" ]]; then
  echo "Refusing to overwrite existing run directory: $RUN_ROOT" >&2
  exit 1
fi

mkdir -p \
  "${RESULT_DIR}/mandates" \
  "${SCRATCH_DIR}/seats/coordinator" \
  "${SCRATCH_DIR}/seats/verifier" \
  "${SCRATCH_DIR}/worktrees" \
  "${SCRATCH_DIR}/auditor" \
  "${SCRATCH_DIR}/checks" \
  "${SCRATCH_DIR}/specs" \
  "${SCRATCH_DIR}/logs"

if [[ -n "$SPEC_DIR" && -d "$SPEC_DIR" ]]; then
  for s in $STAGE_LIST; do
    if [[ -f "${SPEC_DIR}/stage-${s}.md" ]]; then
      cp "${SPEC_DIR}/stage-${s}.md" "${SCRATCH_DIR}/specs/stage-${s}.md"
    fi
  done
fi

sync_mandate() {
  local src="$1"
  local dst="$2"
  local harness="$3"
  local model="$4"
  sed -E \
    -e "s|^Harness:.*$|Harness: ${harness}|" \
    -e "s|^Model:.*$|Model: ${model}|" \
    "$src" > "$dst"
}

VERIFIER_SEAT_NAME="${SEAT_PREFIX}-verifier"
if [[ "$SEAT_PREFIX" == "df14" ]]; then
  VERIFIER_SEAT_NAME="spike-verifier"
fi

if [[ "$PRESET" == "3-frontier" ]]; then
  sync_mandate "${ROOT_DIR}/factory/mandates/coordinator.md"  "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"  "Codex"       "$MODEL_A"
  sync_mandate "${ROOT_DIR}/factory/mandates/builder.md"      "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md"      "Antigravity" "$BUILDER_MANDATE_MODEL"
  sync_mandate "${ROOT_DIR}/factory/mandates/spec-auditor.md" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md" "Codex"       "$AUDITOR_MODEL"
  sync_mandate "${ROOT_DIR}/factory/mandates/verifier.md"     "${RESULT_DIR}/mandates/${VERIFIER_SEAT_NAME}.md"        "Codex"       "$MODEL_A"
  FACTORY_DESC="Four-seat local BAND Desktop 3-Frontier multi-harness factory (\`${SEAT_PREFIX}-coordinator\` on Codex/${MODEL_A}, \`${SEAT_PREFIX}-builder\` on Antigravity/${BUILDER_MANDATE_MODEL}, \`${SEAT_PREFIX}-spec-auditor\` on Codex/${AUDITOR_MODEL}, \`${VERIFIER_SEAT_NAME}\` on Codex/${MODEL_A}) backed by deterministic proof-gated MCP tools (\`dfmcp_*\`)."
else
  sync_mandate "${ROOT_DIR}/factory/mandates/coordinator.md"  "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"  "Codex" "$MODEL_A"
  sync_mandate "${ROOT_DIR}/factory/mandates/builder.md"      "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md"      "Codex" "$MODEL_A"
  sync_mandate "${ROOT_DIR}/factory/mandates/spec-auditor.md" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md" "Codex" "$MODEL_B"
  sync_mandate "${ROOT_DIR}/factory/mandates/verifier.md"     "${RESULT_DIR}/mandates/${VERIFIER_SEAT_NAME}.md"        "Codex" "$MODEL_B"
  FACTORY_DESC="Four-seat local BAND Desktop Codex factory (\`${SEAT_PREFIX}-coordinator\`, \`${SEAT_PREFIX}-builder\`, \`${SEAT_PREFIX}-spec-auditor\`, \`${VERIFIER_SEAT_NAME}\`) backed by deterministic proof-gated MCP tools (\`dfmcp_*\`)."
fi

TRACK_LABEL="${TRACK:-custom}"
cat > "${RESULT_DIR}/README.md" <<EOF
# Proof-Gated Dark Factory — ${TRACK_LABEL}

Automated submission repository for track \`${TRACK_LABEL}\` (\`${RUN_ID}\`).
EOF

cat > "${RESULT_DIR}/FACTORY.md" <<EOF
# Factory Architecture & Run Notes (${RUN_ID})

${FACTORY_DESC}
EOF

git -C "$RESULT_DIR" init -b main >/dev/null
git -C "$RESULT_DIR" config user.name "dark-factory"
git -C "$RESULT_DIR" config user.email "factory@dark-factory.local"
git -C "$RESULT_DIR" config commit.gpgsign false
git -C "$RESULT_DIR" add README.md FACTORY.md mandates/
git -C "$RESULT_DIR" commit -m "Initialize submission repository and mandates" >/dev/null

COMMON_MCP_ARGS=(
  --mcp-arg "--run-root" --mcp-arg "$RUN_ROOT"
  --mcp-arg "--harness-root" --mcp-arg "$HARNESS_ROOT"
  --mcp-arg "--harness-python" --mcp-arg "$HARNESS_PYTHON"
  --mcp-arg "--max-stages" --mcp-arg "$MAX_STAGES"
  --mcp-arg "--strict-roles"
)
if [[ -n "$SPEC_DIR" ]]; then
  COMMON_MCP_ARGS+=(--mcp-arg "--spec-dir" --mcp-arg "$SPEC_DIR")
fi
if [[ -n "$TRACK" ]]; then
  COMMON_MCP_ARGS+=(--mcp-arg "--track" --mcp-arg "$TRACK")
fi
if [[ -n "$SCAFFOLD_DIR" ]]; then
  COMMON_MCP_ARGS+=(--mcp-arg "--scaffold-dir" --mcp-arg "$SCAFFOLD_DIR")
fi

# 1. Proxy Codex home (Coordinator + Verifier, or all 4 in proxy-only preset).
"${ROOT_DIR}/scripts/setup-codex-home.sh" \
  --auth-mode proxy \
  --codex-home "$CODEX_HOME_DIR" \
  --proxy-url "$PROXY_URL" \
  --model "$MODEL_A" \
  --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
  "${COMMON_MCP_ARGS[@]}" \
  --trust-dir "$RESULT_DIR" \
  --trust-dir "${SCRATCH_DIR}/seats/coordinator" \
  --trust-dir "${SCRATCH_DIR}/seats/verifier" \
  --trust-dir "${SCRATCH_DIR}/worktrees" \
  --trust-dir "${SCRATCH_DIR}/worktrees/stage-1-builder" \
  --trust-dir "${SCRATCH_DIR}/worktrees/stage-2-builder" \
  --trust-dir "${SCRATCH_DIR}/worktrees/stage-3-builder" \
  --trust-dir "${SCRATCH_DIR}/worktrees/stage-4-builder" \
  --trust-dir "${SCRATCH_DIR}/auditor" \
  --trust-dir "${SCRATCH_DIR}/auditor/stage-1" \
  --trust-dir "${SCRATCH_DIR}/auditor/stage-2" \
  --trust-dir "${SCRATCH_DIR}/auditor/stage-3" \
  --trust-dir "${SCRATCH_DIR}/auditor/stage-4" >/dev/null

cat > "${CODEX_HOME_DIR}/seat-models.env" <<EOF
DF_SEAT_MODEL_A="${MODEL_A}"
DF_SEAT_MODEL_B="${MODEL_B}"
EOF

if [[ "$PRESET" == "3-frontier" ]]; then
  # 2. Isolated ChatGPT subscription home for Spec-Auditor (only configure if auth.json exists or live run).
  if [[ -f "${HOME}/.codex/auth.json" ]]; then
    "${ROOT_DIR}/scripts/setup-codex-home.sh" \
      --auth-mode subscription \
      --codex-home "$CHATGPT_CODEX_HOME" \
      --model "$AUDITOR_MODEL" \
      --reasoning-effort "$AUDITOR_EFFORT" \
      --disable-shell \
      --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
      "${COMMON_MCP_ARGS[@]}" \
      --trust-dir "$RESULT_DIR" \
      --trust-dir "${SCRATCH_DIR}/auditor" \
      --trust-dir "${SCRATCH_DIR}/auditor/stage-1" \
      --trust-dir "${SCRATCH_DIR}/auditor/stage-2" \
      --trust-dir "${SCRATCH_DIR}/auditor/stage-3" \
      --trust-dir "${SCRATCH_DIR}/auditor/stage-4" >/dev/null
  elif [[ "$DRY_RUN" != "1" ]]; then
    echo "Error: ${HOME}/.codex/auth.json missing for 3-frontier subscription seat" >&2
    exit 1
  fi

  # 3. Isolated Antigravity ACP home for Builder.
  AGY_EXTRA_ARGS=()
  if [[ -n "$SPEC_DIR" ]]; then
    AGY_EXTRA_ARGS+=(--spec-dir "$SPEC_DIR")
  fi
  if [[ -n "$TRACK" ]]; then
    AGY_EXTRA_ARGS+=(--track "$TRACK")
  fi
  if [[ -n "$SCAFFOLD_DIR" ]]; then
    AGY_EXTRA_ARGS+=(--scaffold-dir "$SCAFFOLD_DIR")
  fi
  "${ROOT_DIR}/scripts/setup-agy-home.sh" \
    --gemini-dir "$AGY_GEMINI_DIR" \
    --model-label "Gemini 4 Hydrogen (High)" \
    --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
    --run-root "$RUN_ROOT" \
    --harness-root "$HARNESS_ROOT" \
    --harness-python "$HARNESS_PYTHON" \
    --max-stages "$MAX_STAGES" \
    --strict-roles \
    "${AGY_EXTRA_ARGS[@]}" \
    --seat-role "builder" \
    --instructions-file "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md" \
    --trust-dir "${SCRATCH_DIR}/worktrees" \
    --trust-dir "${SCRATCH_DIR}/worktrees/stage-1-builder" \
    --trust-dir "${SCRATCH_DIR}/worktrees/stage-2-builder" \
    --trust-dir "${SCRATCH_DIR}/worktrees/stage-3-builder" \
    --trust-dir "${SCRATCH_DIR}/worktrees/stage-4-builder" >/dev/null

  cp "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md" "${SCRATCH_DIR}/worktrees/GEMINI.md"
  chmod 0644 "${SCRATCH_DIR}/worktrees/GEMINI.md"
fi

if [[ "$DRY_RUN" == "1" ]]; then
  echo "DRY_RUN_OK preset=${PRESET} run_root=${RUN_ROOT} codex_home=${CODEX_HOME_DIR}"
  exit 0
fi

# Ensure local llm-proxy.mjs is healthy.
if ! curl -fsS "${PROXY_URL%/v1}/health" >/dev/null 2>&1; then
  nohup node "${ROOT_DIR}/factory/src/llm-proxy.mjs" \
    --config "$UPSTREAMS_FILE" \
    --usage-log "${SCRATCH_DIR}/logs/llm-usage.jsonl" \
    --host 127.0.0.1 \
    --port 8080 \
    > "${SCRATCH_DIR}/logs/proxy.log" 2>&1 &
  sleep 1
  curl -fsS "${PROXY_URL%/v1}/health" >/dev/null
fi

BAND_BIN="${HOME}/.local/bin/band"
PROXY_WRAPPER="${ROOT_DIR}/scripts/codex-df-seat.sh"
CHATGPT_WRAPPER="${ROOT_DIR}/scripts/codex-df-chatgpt-seat.sh"
AGY_WRAPPER="${ROOT_DIR}/scripts/agy-df-builder.sh"

create_or_update_codex_seat() {
  local name="$1"
  local cwd="$2"
  local auth="$3"
  local wrapper="$4"
  local sandbox="$5"
  local model="$6"
  local effort="$7"
  local mandate_file="$8"
  local handle="${OWNER_HANDLE}/${name}"
  local effort_args=()
  if [[ -n "$effort" ]]; then
    effort_args=(--runtime-effort "$effort")
  fi

  if "$BAND_BIN" list | grep -q "${handle} "; then
    "$BAND_BIN" agent instructions set --as "$handle" --instructions-file "$mandate_file" >/dev/null
    "$BAND_BIN" runtime template set \
      --as "$handle" \
      --transport codex-app-server \
      --spawn-cwd "$cwd" \
      --spawn-command "$wrapper" \
      --runtime-auth "$auth" \
      --runtime-model "$model" \
      "${effort_args[@]}" \
      --runtime-approval never \
      --runtime-sandbox "$sandbox" \
      --runtime-web-search false \
      --apply-and-restart >/dev/null
  else
    "$BAND_BIN" agent create \
      --session "$name" \
      --name "$name" \
      --cwd "$cwd" \
      --transport codex-app-server \
      --spawn-command "$wrapper" \
      --runtime-auth "$auth" \
      --runtime-model "$model" \
      "${effort_args[@]}" \
      --runtime-approval never \
      --runtime-sandbox "$sandbox" \
      --runtime-web-search false \
      --instructions-file "$mandate_file" \
      --json >/dev/null
  fi
}

create_or_update_acp_seat() {
  local name="$1"
  local cwd="$2"
  local wrapper="$3"
  local model="$4"
  local handle="${OWNER_HANDLE}/${name}"

  if "$BAND_BIN" list | grep -q "${handle} "; then
    "$BAND_BIN" runtime template set \
      --as "$handle" \
      --transport acp \
      --acp-registry-id "" \
      --spawn-cwd "$cwd" \
      --spawn-command "$wrapper" \
      --runtime-model "$model" \
      --acp-options '{"thought_level":"high"}' \
      --apply-and-restart >/dev/null
  else
    "$BAND_BIN" agent create \
      --session "$name" \
      --name "$name" \
      --cwd "$cwd" \
      --transport acp \
      --acp-registry-id "" \
      --spawn-command "$wrapper" \
      --runtime-model "$model" \
      --acp-options '{"thought_level":"high"}' \
      --json >/dev/null
  fi
}

if [[ "$PRESET" == "3-frontier" ]]; then
  create_or_update_codex_seat "${SEAT_PREFIX}-coordinator"  "${SCRATCH_DIR}/seats/coordinator" "inherit"      "$PROXY_WRAPPER"   "read-only"       "$MODEL_A"        ""                "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"
  create_or_update_acp_seat   "${SEAT_PREFIX}-builder"      "${SCRATCH_DIR}/worktrees"                      "$AGY_WRAPPER"                      "$BUILDER_MODEL"
  create_or_update_codex_seat "${SEAT_PREFIX}-spec-auditor" "${SCRATCH_DIR}/auditor"           "subscription" "$CHATGPT_WRAPPER" "workspace-write" "$AUDITOR_MODEL"  "$AUDITOR_EFFORT" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md"
  create_or_update_codex_seat "${VERIFIER_SEAT_NAME}"        "${SCRATCH_DIR}/seats/verifier"    "inherit"      "$PROXY_WRAPPER"   "read-only"       "$MODEL_B"        ""                "${RESULT_DIR}/mandates/${VERIFIER_SEAT_NAME}.md"
else
  create_or_update_codex_seat "${SEAT_PREFIX}-coordinator"  "${SCRATCH_DIR}/seats/coordinator" "inherit" "$PROXY_WRAPPER" "read-only"       "$MODEL_A" "" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"
  create_or_update_codex_seat "${SEAT_PREFIX}-builder"      "${SCRATCH_DIR}/worktrees"         "inherit" "$PROXY_WRAPPER" "workspace-write" "$MODEL_A" "" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md"
  create_or_update_codex_seat "${SEAT_PREFIX}-spec-auditor" "${SCRATCH_DIR}/auditor"           "inherit" "$PROXY_WRAPPER" "workspace-write" "$MODEL_B" "" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md"
  create_or_update_codex_seat "${VERIFIER_SEAT_NAME}"        "${SCRATCH_DIR}/seats/verifier"    "inherit" "$PROXY_WRAPPER" "read-only"       "$MODEL_B" "" "${RESULT_DIR}/mandates/${VERIFIER_SEAT_NAME}.md"
fi

if [[ "$PREPARE_ONLY" == "1" ]]; then
  echo "PREPARED_OK preset=${PRESET} run_root=${RUN_ROOT} result_dir=${RESULT_DIR} scratch_dir=${SCRATCH_DIR}"
  exit 0
fi

ROOM_ID=$("$BAND_BIN" chat new \
  --as "${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator" \
  --with "${OWNER_HANDLE}/${SEAT_PREFIX}-builder" \
  --with "${OWNER_HANDLE}/${SEAT_PREFIX}-spec-auditor" \
  --with "${OWNER_HANDLE}/${VERIFIER_SEAT_NAME}")

"$BAND_BIN" chat add --as "${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator" "$ROOM_ID" "$OWNER_HANDLE" >/dev/null
"$BAND_BIN" room rename "$ROOM_ID" "$ROOM_TITLE" >/dev/null

COORD_ID=$("$BAND_BIN" room participants "$ROOM_ID" | awk -v h="${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator" '$1==h {for(i=1;i<=NF;i++) if($i ~ /^id=/) {sub(/^id=/,"",$i); sub(/\)$/,"",$i); print $i}}')

if [[ -n "$SPEC_DIR" ]]; then
  COORD_SPECS_DIR="${SCRATCH_DIR}/seats/coordinator/task-specs"
  mkdir -p "$COORD_SPECS_DIR"
  for s in $STAGE_LIST; do
    if [[ -f "${SPEC_DIR}/stage-${s}.md" ]]; then
      cp "${SPEC_DIR}/stage-${s}.md" "${COORD_SPECS_DIR}/stage-${s}.md"
    fi
  done
fi

PROMPT_FILE="${SCRATCH_DIR}/initial-prompt.md"
cat > "$PROMPT_FILE" <<EOF
@[[${COORD_ID}]] Execute stages (${STAGE_LIST}) sequentially and autonomously with your team (@${OWNER_HANDLE}/${SEAT_PREFIX}-builder, @${OWNER_HANDLE}/${SEAT_PREFIX}-spec-auditor, @${OWNER_HANDLE}/${VERIFIER_SEAT_NAME}).

Stage specification files are located in \`./task-specs/stage-N.md\` (and are also returned inline by \`dfmcp_prepare(stage)\`). Start with Stage 1 only: call \`dfmcp_prepare(1)\` first, then assign Builder and Spec-Auditor — do NOT tag Verifier during kickoff. Proceed to Stage N+1 only after Stage N is sealed. Do not ask the user questions.
EOF

"$BAND_BIN" room send "$ROOM_ID" --mention "$COORD_ID" "$(cat "$PROMPT_FILE")" >/dev/null

echo "LAUNCHED_OK preset=${PRESET} room_id=${ROOM_ID} run_root=${RUN_ROOT} coord_id=${COORD_ID}"
