#!/usr/bin/env bash
set -euo pipefail

# Resets the ad-hoc live BAND workspace (`runs/ad-hoc-live`) with NO pre-baked --spec-dir,
# syncs 3-Frontier mandates and isolated Codex/ChatGPT/Antigravity homes, deletes old BAND rooms,
# and verifies all 4 seats + proxy are ready for a fresh room in BAND Desktop.

DELETE_ALL_ROOMS="0"
PRUNE_DOCKER="0"

usage() {
  cat <<'EOF'
Usage: reset-live-room.sh [options]

Safe defaults: preserves existing BAND rooms and only removes Dark Factory containers/networks
(`df-svc-*`, `df-run-*`, `df-probe-*`, `df-judge-check-*`, `df-gate-*`).

Options:
  --delete-all-rooms   Explicitly delete all existing BAND rooms (ONLY use after exporting room.json!)
  --prune-docker       Also prune broad Docker names (`stage-*`, `reading-room*`)
  -h, --help           Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --delete-all-rooms) DELETE_ALL_ROOMS="1"; shift 1 ;;
    --prune-docker) PRUNE_DOCKER="1"; shift 1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUN_ROOT="${ROOT_DIR}/runs/ad-hoc-live"
RESULT_DIR="${RUN_ROOT}/result"
SCRATCH_DIR="${RUN_ROOT}/scratch"

PROXY_CODEX_HOME="${HOME}/.codex-dark-factory"
CHATGPT_CODEX_HOME="${HOME}/.codex-df-chatgpt"
AGY_GEMINI_DIR="${HOME}/.gemini-df-builder"
PROXY_URL="http://127.0.0.1:8080/v1"

PROXY_WRAPPER="${ROOT_DIR}/scripts/codex-df-seat.sh"
CHATGPT_WRAPPER="${ROOT_DIR}/scripts/codex-df-chatgpt-seat.sh"
AGY_WRAPPER="${ROOT_DIR}/scripts/agy-df-builder.sh"

# 1. Preserve existing BAND rooms unless --delete-all-rooms is explicitly requested.
if band room list >/dev/null 2>&1; then
  EXISTING_ROOMS="$(band room list 2>/dev/null | awk '/^[0-9a-f-]{36}[[:space:]]/ {print $1}' || true)"
  if [[ -n "$EXISTING_ROOMS" ]]; then
    if [[ "$DELETE_ALL_ROOMS" == "1" ]]; then
      while IFS= read -r room_id; do
        [[ -n "$room_id" ]] || continue
        band room delete --yes "$room_id" >/dev/null 2>&1 || true
      done <<< "$EXISTING_ROOMS"
    else
      echo "PRESERVED_BAND_ROOMS: Existing rooms were NOT deleted (use --delete-all-rooms only after exporting room.json):" >&2
      band room list >&2 || true
    fi
  fi
fi

# 2. Clean Dark Factory leftover test containers/networks narrowly by default.
docker ps -a --format '{{.Names}}' | grep -E '^(df-svc-|df-run-|df-probe-|df-judge-check-)' | xargs -r docker rm -f >/dev/null 2>&1 || true
docker network ls --format '{{.Name}}' | grep -E '^(df-gate-|df-run-)' | xargs -r docker network rm >/dev/null 2>&1 || true
if [[ "$PRUNE_DOCKER" == "1" ]]; then
  docker ps -a --format '{{.Names}}' | grep -E '^(df-|stage-|reading-room)' | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --format '{{.Name}}' | grep -E '^(df-|stage-)' | xargs -r docker network rm >/dev/null 2>&1 || true
fi

# 3. Reset runs/ad-hoc-live cleanly (zero spec files on disk -> chat task only).
chmod -R u+rwx "${SCRATCH_DIR}/worktrees" "${SCRATCH_DIR}/checks" "${SCRATCH_DIR}/auditor" 2>/dev/null || true
rm -rf "${RUN_ROOT}"
mkdir -p \
  "${RESULT_DIR}/mandates" \
  "${SCRATCH_DIR}/seats/coordinator" \
  "${SCRATCH_DIR}/seats/verifier" \
  "${SCRATCH_DIR}/worktrees" \
  "${SCRATCH_DIR}/auditor" \
  "${SCRATCH_DIR}/checks" \
  "${SCRATCH_DIR}/logs"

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

sync_mandate "${ROOT_DIR}/factory/mandates/coordinator.md"  "${RESULT_DIR}/mandates/df14-coordinator.md"  "Codex"       "deepseek-flash"
sync_mandate "${ROOT_DIR}/factory/mandates/builder.md"      "${RESULT_DIR}/mandates/df14-builder.md"      "Antigravity" "gemini-4-neon-high"
sync_mandate "${ROOT_DIR}/factory/mandates/spec-auditor.md" "${RESULT_DIR}/mandates/df14-spec-auditor.md" "Codex"       "gpt-6.3-astra"
sync_mandate "${ROOT_DIR}/factory/mandates/verifier.md"     "${RESULT_DIR}/mandates/spike-verifier.md"    "Codex"       "deepseek-flash"

cat > "${RESULT_DIR}/README.md" <<'EOF'
# Proof-Gated Dark Factory — Live Session

Clean ad-hoc submission repository. Specifications come solely from the active room prompt.
EOF

cat > "${RESULT_DIR}/FACTORY.md" <<'EOF'
# Factory Architecture & Run Notes

Four-seat local BAND Desktop 3-Frontier multi-harness factory (`df14-coordinator` on Codex/DeepSeek, `df14-builder` on Antigravity/Gemini 4 Neon High, `df14-spec-auditor` on Codex/GPT-6.3 Astra High, and `spike-verifier` on Codex/DeepSeek) backed by deterministic proof-gated MCP tools (`dfmcp_*`).
EOF

git -C "$RESULT_DIR" init -b main >/dev/null
git -C "$RESULT_DIR" config user.name "dark-factory"
git -C "$RESULT_DIR" config user.email "factory@dark-factory.local"
git -C "$RESULT_DIR" config commit.gpgsign false
git -C "$RESULT_DIR" add README.md FACTORY.md mandates/
git -C "$RESULT_DIR" commit -m "Initialize submission repository and mandates" >/dev/null

# 4a. Configure ~/.codex-dark-factory (DeepSeek via local proxy, --run-root ONLY).
"${ROOT_DIR}/scripts/setup-codex-home.sh" \
  --auth-mode proxy \
  --codex-home "$PROXY_CODEX_HOME" \
  --proxy-url "$PROXY_URL" \
  --model "deepseek-flash" \
  --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
  --mcp-arg "--run-root" \
  --mcp-arg "$RUN_ROOT" \
  --mcp-arg "--strict-roles" \
  --mcp-arg "--allow-inline-spec" \
  --trust-dir "$RESULT_DIR" \
  --trust-dir "${SCRATCH_DIR}/seats/coordinator" \
  --trust-dir "${SCRATCH_DIR}/seats/verifier" >/dev/null

cat > "${PROXY_CODEX_HOME}/seat-models.env" <<'EOF'
DF_SEAT_MODEL_A="deepseek-flash"
DF_SEAT_MODEL_B="deepseek-flash-verifier"
EOF

# 4b. Configure ~/.codex-df-chatgpt (OpenAI ChatGPT subscription for Spec-Auditor, --run-root ONLY).
"${ROOT_DIR}/scripts/setup-codex-home.sh" \
  --auth-mode subscription \
  --codex-home "$CHATGPT_CODEX_HOME" \
  --model "gpt-6.3-astra" \
  --reasoning-effort "high" \
  --disable-shell \
  --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
  --mcp-arg "--run-root" \
  --mcp-arg "$RUN_ROOT" \
  --mcp-arg "--strict-roles" \
  --mcp-arg "--allow-inline-spec" \
  --trust-dir "$RESULT_DIR" \
  --trust-dir "${SCRATCH_DIR}/auditor" \
  --trust-dir "${SCRATCH_DIR}/auditor/stage-1" \
  --trust-dir "${SCRATCH_DIR}/auditor/stage-2" \
  --trust-dir "${SCRATCH_DIR}/auditor/stage-3" \
  --trust-dir "${SCRATCH_DIR}/auditor/stage-4" >/dev/null

# 4c. Configure ~/.gemini-df-builder (Antigravity ACP for Builder, --run-root ONLY).
"${ROOT_DIR}/scripts/setup-agy-home.sh" \
  --gemini-dir "$AGY_GEMINI_DIR" \
  --model-label "Gemini 4 Neon (High)" \
  --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
  --run-root "$RUN_ROOT" \
  --seat-role "builder" \
  --strict-roles \
  --allow-inline-spec \
  --instructions-file "${RESULT_DIR}/mandates/df14-builder.md" \
  --trust-dir "${SCRATCH_DIR}/worktrees" \
  --trust-dir "${SCRATCH_DIR}/worktrees/stage-1-builder" \
  --trust-dir "${SCRATCH_DIR}/worktrees/stage-2-builder" \
  --trust-dir "${SCRATCH_DIR}/worktrees/stage-3-builder" \
  --trust-dir "${SCRATCH_DIR}/worktrees/stage-4-builder" >/dev/null

cp "${RESULT_DIR}/mandates/df14-builder.md" "${SCRATCH_DIR}/worktrees/GEMINI.md"
chmod 0644 "${SCRATCH_DIR}/worktrees/GEMINI.md"

# 5. Restart proxy & Band daemon so config + upstreams.json take effect cleanly, then sync 4 seats.
systemctl --user restart df-llm-proxy.service band-desktop-df.service
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if band list >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

sync_codex_seat() {
  local handle="$1"
  local cwd="$2"
  local auth="$3"
  local wrapper="$4"
  local sandbox="$5"
  local model="$6"
  local effort="$7"
  local mandate="$8"
  band agent instructions set --as "$handle" --instructions-file "$mandate" >/dev/null
  local effort_args=()
  if [[ -n "$effort" ]]; then
    effort_args=(--runtime-effort "$effort")
  fi
  band runtime template set \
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
}

sync_acp_seat() {
  local handle="$1"
  local cwd="$2"
  local wrapper="$3"
  local model="$4"
  band runtime template set \
    --as "$handle" \
    --transport acp \
    --acp-registry-id "" \
    --spawn-cwd "$cwd" \
    --spawn-command "$wrapper" \
    --runtime-model "$model" \
    --acp-options '{"thought_level":"high"}' \
    --apply-and-restart >/dev/null
}

sync_codex_seat "grujovic.igor89/df14-coordinator" "${SCRATCH_DIR}/seats/coordinator" "inherit"      "$PROXY_WRAPPER"   "read-only"       "deepseek-flash"          ""     "${RESULT_DIR}/mandates/df14-coordinator.md"
sync_acp_seat   "grujovic.igor89/df14-builder"     "${SCRATCH_DIR}/worktrees"                      "$AGY_WRAPPER"                      "gemini-4-neon"
sync_codex_seat "grujovic.igor89/df14-spec-auditor" "${SCRATCH_DIR}/auditor"           "subscription" "$CHATGPT_WRAPPER" "workspace-write" "gpt-6.3-astra"           "high" "${RESULT_DIR}/mandates/df14-spec-auditor.md"
sync_codex_seat "grujovic.igor89/spike-verifier"   "${SCRATCH_DIR}/seats/verifier"     "inherit"      "$PROXY_WRAPPER"   "read-only"       "deepseek-flash-verifier" ""     "${RESULT_DIR}/mandates/spike-verifier.md"

EXPECTED_SEATS=(
  "grujovic.igor89/df14-coordinator"
  "grujovic.igor89/df14-builder"
  "grujovic.igor89/df14-spec-auditor"
  "grujovic.igor89/spike-verifier"
)

seat_connected() {
  local list_out="$1"
  local handle="$2"
  printf '%s\n' "$list_out" | awk -v h="$handle" '
    $1 == h {
      line = tolower($0)
      if (line ~ /(^|[^a-z])connected([^a-z]|$)/ && line !~ /(starting|reconnecting|stopped|disconnected|error)/) {
        ok = 1
      }
    }
    END { exit !ok }
  '
}

ALL_CONNECTED="0"
LAST_STATUS=""
for _ in $(seq 1 15); do
  LAST_STATUS="$(band list 2>&1 || true)"
  missing="0"
  for h in "${EXPECTED_SEATS[@]}"; do
    if ! seat_connected "$LAST_STATUS" "$h"; then
      missing="1"
      break
    fi
  done
  if [[ "$missing" == "0" ]]; then
    ALL_CONNECTED="1"
    break
  fi
  sleep 2
done

if [[ "$ALL_CONNECTED" != "1" ]]; then
  echo "TEAM_INCOMPLETE: Not all 4 seats reported Connected after reset." >&2
  printf '%s\n' "$LAST_STATUS" >&2
  exit 1
fi

echo "=== RESET_LIVE_ROOM_OK ==="
echo "run_root=${RUN_ROOT}"
echo "rooms: $(band room list 2>&1 | tr '\n' ' ')"
echo "proxy: $(curl -fsS http://127.0.0.1:8080/health)"
band list 2>&1 | grep -E 'df14-|spike-verifier' || true
