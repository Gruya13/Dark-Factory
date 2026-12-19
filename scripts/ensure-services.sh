#!/usr/bin/env bash
set -euo pipefail

# Ensures local Dark Factory runtime prerequisites (llm-proxy + BAND Desktop + Docker)
# are healthy, re-spawning transient systemd --user units cleanly after a reboot.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PROXY_URL="http://127.0.0.1:8080/health"
PROXY_UNIT="df-llm-proxy"
BAND_UNIT="band-desktop-df"
BAND_BIN="${HOME}/.local/bin/band"
mkdir -p "${ROOT_DIR}/logs"

echo "=== Ensuring Dark Factory Services ==="

if ! curl -fsS "$PROXY_URL" >/dev/null 2>&1; then
  echo "Starting ${PROXY_UNIT}.service via systemd-run --user..."
  systemctl --user stop "${PROXY_UNIT}.service" >/dev/null 2>&1 || true
  systemctl --user reset-failed "${PROXY_UNIT}.service" >/dev/null 2>&1 || true
  systemd-run --user \
    --unit="$PROXY_UNIT" \
    --working-directory="${ROOT_DIR}/factory" \
    /usr/bin/env node src/llm-proxy.mjs \
      --host 127.0.0.1 \
      --port 8080 \
      --config ./upstreams.json \
      --usage-log ../logs/llm-usage.jsonl >/dev/null
  for _ in $(seq 1 25); do
    if curl -fsS "$PROXY_URL" >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
fi

curl -fsS "$PROXY_URL"
echo ""

if ! "$BAND_BIN" list >/dev/null 2>&1; then
  echo "Starting ${BAND_UNIT}.service via systemd-run --user..."
  systemctl --user stop "${BAND_UNIT}.service" >/dev/null 2>&1 || true
  systemctl --user reset-failed "${BAND_UNIT}.service" >/dev/null 2>&1 || true
  systemd-run --user \
    --unit="$BAND_UNIT" \
    "${ROOT_DIR}/scripts/start-band-desktop.sh" >/dev/null
  for _ in $(seq 1 30); do
    if "$BAND_BIN" list >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
fi

echo "band-desktop-df.service: $(systemctl --user is-active "${BAND_UNIT}.service" 2>/dev/null || echo 'external/unknown')"
"$BAND_BIN" list

if ! docker info >/dev/null 2>&1; then
  echo "Error: Docker daemon is not accessible" >&2
  exit 1
fi
echo "docker: ok"
echo "SERVICES_OK"
