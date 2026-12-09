#!/usr/bin/env bash
set -euo pipefail

# One-command autonomous run launcher for Proof-Gated Dark Factory.
# Prepares isolated runs/<run-id>/{result,scratch}, copies & syncs mandates,
# configures ~/.codex-dark-factory, verifies llm-proxy.mjs, creates/updates 4 BAND seats,
# opens a fresh BAND room, and dispatches the single initial prompt.

ROOT_DIR="/home/gru/Projects/Dark-Factory"
RUN_ID=""
TRACK="toy"
SPEC_DIR="${ROOT_DIR}/arena/tlv-buildathon-2026/challenges/toy/spec"
SCAFFOLD_DIR=""
HARNESS_ROOT="${ROOT_DIR}/arena/tlv-buildathon-2026"
HARNESS_PYTHON="${ROOT_DIR}/arena/tlv-buildathon-2026/.venv/bin/python"
UPSTREAMS_FILE="${ROOT_DIR}/factory/upstreams.json"
CODEX_HOME_DIR="${HOME}/.codex-dark-factory"
PROXY_URL="http://127.0.0.1:8080/v1"
MODEL_A="qwen2.5-14b"
MODEL_B="qwen2.5-7b"
ROOM_TITLE=""
STAGE_LIST="1 2 3 4"
SEAT_PREFIX="df"
OWNER_HANDLE="grujovic.igor89"
DRY_RUN="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id) RUN_ID="$2"; shift 2 ;;
    --track) TRACK="$2"; shift 2 ;;
    --spec-dir) SPEC_DIR="$2"; shift 2 ;;
    --scaffold-dir) SCAFFOLD_DIR="$2"; shift 2 ;;
    --harness-root) HARNESS_ROOT="$2"; shift 2 ;;
    --harness-python) HARNESS_PYTHON="$2"; shift 2 ;;
    --upstreams) UPSTREAMS_FILE="$2"; shift 2 ;;
    --codex-home) CODEX_HOME_DIR="$2"; shift 2 ;;
    --proxy-url) PROXY_URL="$2"; shift 2 ;;
    --model-a) MODEL_A="$2"; shift 2 ;;
    --model-b) MODEL_B="$2"; shift 2 ;;
    --room-title) ROOM_TITLE="$2"; shift 2 ;;
    --stages) STAGE_LIST="$2"; shift 2 ;;
    --seat-prefix) SEAT_PREFIX="$2"; shift 2 ;;
    --owner) OWNER_HANDLE="$2"; shift 2 ;;
    --dry-run) DRY_RUN="1"; shift 1 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$RUN_ID" ]]; then
  RUN_ID="${TRACK}-$(date +%Y%m%d-%H%M%S)"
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
  "${SCRATCH_DIR}/logs"

# Copy master English mandates into result/mandates/ and align Model: declarations.
sync_mandate() {
  local src="$1"
  local dst="$2"
  local model="$3"
  sed -E "s|^Model:.*$|Model: ${model}|" "$src" > "$dst"
}

sync_mandate "${ROOT_DIR}/factory/mandates/coordinator.md"  "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"  "$MODEL_A"
sync_mandate "${ROOT_DIR}/factory/mandates/builder.md"      "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md"      "$MODEL_A"
sync_mandate "${ROOT_DIR}/factory/mandates/spec-auditor.md" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md" "$MODEL_B"
sync_mandate "${ROOT_DIR}/factory/mandates/verifier.md"     "${RESULT_DIR}/mandates/${SEAT_PREFIX}-verifier.md"     "$MODEL_B"

cat > "${RESULT_DIR}/README.md" <<EOF
# Proof-Gated Dark Factory — ${TRACK}

Automated submission repository for track \`${TRACK}\` (\`${RUN_ID}\`).
EOF

cat > "${RESULT_DIR}/FACTORY.md" <<EOF
# Factory Architecture & Run Notes (${RUN_ID})

Four-seat local BAND Desktop Codex factory (\`${SEAT_PREFIX}-coordinator\`, \`${SEAT_PREFIX}-builder\`, \`${SEAT_PREFIX}-spec-auditor\`, \`${SEAT_PREFIX}-verifier\`) backed by deterministic proof-gated MCP tools (\`dfmcp_*\`).
EOF

# Initialize clean submission git repository on main.
git -C "$RESULT_DIR" init -b main >/dev/null
git -C "$RESULT_DIR" config user.name "dark-factory"
git -C "$RESULT_DIR" config user.email "factory@dark-factory.local"
git -C "$RESULT_DIR" config commit.gpgsign false
git -C "$RESULT_DIR" add README.md FACTORY.md mandates/
git -C "$RESULT_DIR" commit -m "Initialize submission repository and mandates" >/dev/null

# Configure isolated CODEX_HOME with trusted directories and dark-factory-mcp CLI args.
"${ROOT_DIR}/scripts/setup-codex-home.sh" \
  --codex-home "$CODEX_HOME_DIR" \
  --proxy-url "$PROXY_URL" \
  --model "$MODEL_A" \
  --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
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

python3 - "$CODEX_HOME_DIR" "$RUN_ROOT" "$SPEC_DIR" "$SCAFFOLD_DIR" "$TRACK" "$HARNESS_ROOT" "$HARNESS_PYTHON" <<'PY'
import json, pathlib, sys
codex_home, run_root, spec_dir, scaffold_dir, track, harness_root, harness_python = sys.argv[1:8]
cfg = pathlib.Path(codex_home) / "config.toml"
txt = cfg.read_text(encoding="utf-8")
old = 'args = ["/home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs"]'
args = [
    "/home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs",
    "--run-root", run_root,
    "--spec-dir", spec_dir,
    "--track", track,
    "--harness-root", harness_root,
    "--harness-python", harness_python,
]
if scaffold_dir:
    args.extend(["--scaffold-dir", scaffold_dir])
new = "args = " + json.dumps(args)
assert old in txt, "Expected mcp_servers.factory args line in config.toml"
cfg.write_text(txt.replace(old, new, 1), encoding="utf-8")
PY

if [[ "$DRY_RUN" == "1" ]]; then
  echo "DRY_RUN_OK run_root=${RUN_ROOT} codex_home=${CODEX_HOME_DIR}"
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
WRAPPER="${ROOT_DIR}/scripts/codex-df-seat.sh"

# Create or update the 4 seats with their synced mandates.
create_or_update_seat() {
  local role="$1"
  local cwd="$2"
  local sandbox="$3"
  local model="$4"
  local mandate_file="$5"
  local name="${SEAT_PREFIX}-${role}"
  local handle="${OWNER_HANDLE}/${name}"

  if "$BAND_BIN" list | grep -q "${handle} "; then
    "$BAND_BIN" agent instructions set --as "$handle" --instructions-file "$mandate_file" >/dev/null
    "$BAND_BIN" runtime template set \
      --as "$handle" \
      --spawn-cwd "$cwd" \
      --spawn-command "$WRAPPER" \
      --runtime-model "$model" \
      --runtime-approval never \
      --runtime-sandbox "$sandbox" \
      --runtime-web-search false \
      >/dev/null
  else
    "$BAND_BIN" agent create \
      --session "$name" \
      --name "$name" \
      --cwd "$cwd" \
      --transport codex-app-server \
      --spawn-command "$WRAPPER" \
      --runtime-model "$model" \
      --runtime-approval never \
      --runtime-sandbox "$sandbox" \
      --runtime-web-search false \
      --instructions-file "$mandate_file" \
      --json >/dev/null
  fi
}

create_or_update_seat "coordinator"  "${SCRATCH_DIR}/seats/coordinator" "read-only"       "$MODEL_A" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"
create_or_update_seat "builder"      "${SCRATCH_DIR}/worktrees"         "workspace-write" "$MODEL_A" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md"
create_or_update_seat "spec-auditor" "${SCRATCH_DIR}/auditor"           "workspace-write" "$MODEL_B" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md"
create_or_update_seat "verifier"     "${SCRATCH_DIR}/seats/verifier"    "read-only"       "$MODEL_B" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-verifier.md"

ROOM_ID=$("$BAND_BIN" chat new \
  --as "${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator" \
  --with "${OWNER_HANDLE}/${SEAT_PREFIX}-builder" \
  --with "${OWNER_HANDLE}/${SEAT_PREFIX}-spec-auditor" \
  --with "${OWNER_HANDLE}/${SEAT_PREFIX}-verifier")

"$BAND_BIN" chat add --as "${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator" "$ROOM_ID" "$OWNER_HANDLE" >/dev/null
"$BAND_BIN" room rename "$ROOM_ID" "$ROOM_TITLE" >/dev/null

COORD_ID=$("$BAND_BIN" room participants "$ROOM_ID" | awk -v h="${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator" '$1==h {for(i=1;i<=NF;i++) if($i ~ /^id=/) {sub(/^id=/,"",$i); sub(/\)$/,"",$i); print $i}}')

# Stage specification files in Coordinator's working folder (avoids BAND 5000-char message cap).
COORD_SPECS_DIR="${SCRATCH_DIR}/seats/coordinator/task-specs"
mkdir -p "$COORD_SPECS_DIR"
for s in $STAGE_LIST; do
  if [[ -f "${SPEC_DIR}/stage-${s}.md" ]]; then
    cp "${SPEC_DIR}/stage-${s}.md" "${COORD_SPECS_DIR}/stage-${s}.md"
  fi
done

PROMPT_FILE="${SCRATCH_DIR}/initial-prompt.md"
cat > "$PROMPT_FILE" <<EOF
@[[${COORD_ID}]] Execute stages (${STAGE_LIST}) sequentially and autonomously with your team (@${OWNER_HANDLE}/${SEAT_PREFIX}-builder, @${OWNER_HANDLE}/${SEAT_PREFIX}-spec-auditor, @${OWNER_HANDLE}/${SEAT_PREFIX}-verifier).

Stage specification files are located in \`./task-specs/stage-N.md\` (and are also returned inline by \`dfmcp_prepare(stage)\`). Start with Stage 1 only: call \`dfmcp_prepare(1)\` first, then assign Builder and Spec-Auditor — do NOT tag Verifier during kickoff. Proceed to Stage N+1 only after Stage N is sealed. Do not ask the user questions.
EOF

"$BAND_BIN" room send "$ROOM_ID" --mention "$COORD_ID" "$(cat "$PROMPT_FILE")" >/dev/null

echo "LAUNCHED_OK room_id=${ROOM_ID} run_root=${RUN_ROOT} coord_id=${COORD_ID}"
