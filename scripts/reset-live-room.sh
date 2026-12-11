#!/usr/bin/env bash
set -euo pipefail

# Resets the ad-hoc live BAND workspace (`runs/ad-hoc-live`) with NO pre-baked --spec-dir,
# syncs updated mandates and ~/.codex-dark-factory/config.toml, deletes old BAND rooms,
# and verifies all 4 seats + proxy are ready for a fresh room in BAND Desktop.

ROOT_DIR="/home/gru/Projects/Dark-Factory"
RUN_ROOT="${ROOT_DIR}/runs/ad-hoc-live"
RESULT_DIR="${RUN_ROOT}/result"
SCRATCH_DIR="${RUN_ROOT}/scratch"
CODEX_HOME_DIR="${HOME}/.codex-dark-factory"
PROXY_URL="http://127.0.0.1:8080/v1"
WRAPPER="${ROOT_DIR}/scripts/codex-df-seat.sh"

# 1. Remove any leftover BAND rooms so old room runtimes cannot wake up.
if band room list >/dev/null 2>&1; then
  while IFS= read -r room_id; do
    [[ -n "$room_id" ]] || continue
    band room delete --yes "$room_id" >/dev/null 2>&1 || true
  done < <(band room list 2>/dev/null | awk '/^[0-9a-f-]{36}[[:space:]]/ {print $1}')
fi

# 2. Clean any leftover Docker test containers/networks.
docker ps -a --format '{{.Names}}' | grep -E '^(df-|stage-|reading-room|df-svc-)' | xargs -r docker rm -f >/dev/null 2>&1 || true
docker network ls --format '{{.Name}}' | grep -E '^(df-|stage-|df-gate-)' | xargs -r docker network rm >/dev/null 2>&1 || true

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

sed -E 's|^Model:.*$|Model: deepseek-flash|' "${ROOT_DIR}/factory/mandates/coordinator.md" > "${RESULT_DIR}/mandates/df14-coordinator.md"
sed -E 's|^Model:.*$|Model: deepseek-flash|' "${ROOT_DIR}/factory/mandates/builder.md" > "${RESULT_DIR}/mandates/df14-builder.md"
sed -E 's|^Model:.*$|Model: nemotron-30b|' "${ROOT_DIR}/factory/mandates/spec-auditor.md" > "${RESULT_DIR}/mandates/df14-spec-auditor.md"
sed -E 's|^Model:.*$|Model: nemotron-30b-verifier|' "${ROOT_DIR}/factory/mandates/verifier.md" > "${RESULT_DIR}/mandates/spike-verifier.md"

cat > "${RESULT_DIR}/README.md" <<'EOF'
# Proof-Gated Dark Factory — Live Session

Clean ad-hoc submission repository. Specifications come solely from the active room prompt.
EOF

cat > "${RESULT_DIR}/FACTORY.md" <<'EOF'
# Factory Architecture & Run Notes

Four-seat local BAND Desktop Codex factory (`df14-coordinator`, `df14-builder`, `df14-spec-auditor`, `spike-verifier`) backed by `dfmcp_*`.
EOF

git -C "$RESULT_DIR" init -b main >/dev/null
git -C "$RESULT_DIR" config user.name "dark-factory"
git -C "$RESULT_DIR" config user.email "factory@dark-factory.local"
git -C "$RESULT_DIR" config commit.gpgsign false
git -C "$RESULT_DIR" add README.md FACTORY.md mandates/
git -C "$RESULT_DIR" commit -m "Initialize submission repository and mandates" >/dev/null

# 4. Configure ~/.codex-dark-factory/config.toml with --run-root ONLY (no --spec-dir, no --track).
"${ROOT_DIR}/scripts/setup-codex-home.sh" \
  --codex-home "$CODEX_HOME_DIR" \
  --proxy-url "$PROXY_URL" \
  --model "deepseek-flash" \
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

python3 - "$CODEX_HOME_DIR" "$RUN_ROOT" <<'PY'
import json, pathlib, sys
codex_home, run_root = sys.argv[1:3]
cfg = pathlib.Path(codex_home) / "config.toml"
txt = cfg.read_text(encoding="utf-8")
old = 'args = ["/home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs"]'
args = [
    "/home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs",
    "--run-root", run_root,
]
new = "args = " + json.dumps(args)
assert old in txt, "Expected mcp_servers.factory args line in config.toml"
cfg.write_text(txt.replace(old, new, 1), encoding="utf-8")
PY

# 5. Restart proxy & Band daemon so config + upstreams.json take effect cleanly, then sync 4 seats.
systemctl --user restart df-llm-proxy.service band-desktop-df.service
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if band list >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

sync_seat() {
  local handle="$1"
  local cwd="$2"
  local sandbox="$3"
  local model="$4"
  local mandate="$5"
  band agent instructions set --as "$handle" --instructions-file "$mandate" >/dev/null
  band runtime template set \
    --as "$handle" \
    --spawn-cwd "$cwd" \
    --spawn-command "$WRAPPER" \
    --runtime-model "$model" \
    --runtime-approval never \
    --runtime-sandbox "$sandbox" \
    --runtime-web-search false >/dev/null
}

sync_seat "grujovic.igor89/df14-coordinator" "${SCRATCH_DIR}/seats/coordinator" "read-only" "deepseek-flash" "${RESULT_DIR}/mandates/df14-coordinator.md"
sync_seat "grujovic.igor89/df14-builder" "${SCRATCH_DIR}/worktrees" "workspace-write" "deepseek-flash" "${RESULT_DIR}/mandates/df14-builder.md"
sync_seat "grujovic.igor89/df14-spec-auditor" "${SCRATCH_DIR}/auditor" "workspace-write" "nemotron-30b" "${RESULT_DIR}/mandates/df14-spec-auditor.md"
sync_seat "grujovic.igor89/spike-verifier" "${SCRATCH_DIR}/seats/verifier" "read-only" "nemotron-30b-verifier" "${RESULT_DIR}/mandates/spike-verifier.md"

for i in 1 2 3 4 5 6; do
  STATUS=$(band list 2>&1 | grep -E 'df14-|spike-verifier' || true)
  if [[ -n "$STATUS" ]] && ! echo "$STATUS" | grep -qE 'Starting|Reconnecting|Stopped'; then
    break
  fi
  sleep 2
done

echo "=== RESET_LIVE_ROOM_OK ==="
echo "run_root=${RUN_ROOT}"
echo "rooms: $(band room list 2>&1 | tr '\n' ' ')"
echo "proxy: $(curl -fsS http://127.0.0.1:8080/health)"
band list 2>&1 | grep -E 'df14-|spike-verifier' || true
