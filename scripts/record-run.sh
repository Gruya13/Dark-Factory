#!/usr/bin/env bash
set -euo pipefail

# Runs a hands-off soak/recording session under systemd-inhibit:
# - Prevents Hyprland idle/sleep/lid-switch from pausing BAND Desktop or screen recording.
# - Logs RAM, swap, free disk, and active Docker container counts every INTERVAL_SEC to JSONL.
# - Optionally records the screen via gpu-screen-recorder (NVENC on RTX 3050) into an MP4.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUTPUT_MP4=""
METRICS_LOG="${ROOT_DIR}/logs/soak-metrics.jsonl"
DURATION_SEC="3600"
INTERVAL_SEC="30"
CAPTURE_TARGET="screen"
FPS="30"
QUALITY="medium"
NO_VIDEO="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output) OUTPUT_MP4="$2"; shift 2 ;;
    --metrics-log) METRICS_LOG="$2"; shift 2 ;;
    --duration) DURATION_SEC="$2"; shift 2 ;;
    --interval) INTERVAL_SEC="$2"; shift 2 ;;
    --target) CAPTURE_TARGET="$2"; shift 2 ;;
    --fps) FPS="$2"; shift 2 ;;
    --quality) QUALITY="$2"; shift 2 ;;
    --no-video) NO_VIDEO="1"; shift 1 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$(dirname "$METRICS_LOG")"
if [[ -n "$OUTPUT_MP4" ]]; then
  mkdir -p "$(dirname "$OUTPUT_MP4")"
fi

run_inner() {
  local rec_pid=""
  cleanup() {
    if [[ -n "$rec_pid" ]] && kill -0 "$rec_pid" 2>/dev/null; then
      kill -INT "$rec_pid" 2>/dev/null || true
      wait "$rec_pid" 2>/dev/null || true
    fi
  }
  trap cleanup EXIT
  trap 'exit 0' INT TERM

  if [[ "$NO_VIDEO" != "1" && -n "$OUTPUT_MP4" ]]; then
    gpu-screen-recorder \
      -w "$CAPTURE_TARGET" \
      -f "$FPS" \
      -q "$QUALITY" \
      -k h264 \
      -c mp4 \
      -o "$OUTPUT_MP4" &
    rec_pid=$!
  fi

  local start_ts now elapsed
  start_ts=$(date +%s)
  while true; do
    now=$(date +%s)
    elapsed=$((now - start_ts))

    local mem_total_kb mem_avail_kb swap_total_kb swap_free_kb disk_free_mb docker_cnt
    mem_total_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
    mem_avail_kb=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
    swap_total_kb=$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)
    swap_free_kb=$(awk '/^SwapFree:/ {print $2}' /proc/meminfo)
    disk_free_mb=$(df -Pm "$ROOT_DIR" | awk 'NR==2 {print $4}')
    docker_cnt=$(docker ps -q 2>/dev/null | wc -l | tr -d ' ')

    local mem_used_mb=$(( (mem_total_kb - mem_avail_kb) / 1024 ))
    local mem_avail_mb=$(( mem_avail_kb / 1024 ))
    local swap_used_mb=$(( (swap_total_kb - swap_free_kb) / 1024 ))

    printf '{"timestamp":"%s","elapsedSec":%d,"memUsedMb":%d,"memAvailMb":%d,"swapUsedMb":%d,"diskFreeMb":%d,"dockerRunning":%d}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$elapsed" "$mem_used_mb" "$mem_avail_mb" "$swap_used_mb" "$disk_free_mb" "$docker_cnt" \
      >> "$METRICS_LOG"

    if (( elapsed >= DURATION_SEC )); then
      break
    fi
    local remaining=$((DURATION_SEC - elapsed))
    local step=$(( remaining < INTERVAL_SEC ? remaining : INTERVAL_SEC ))
    sleep "$step"
  done
}

export OUTPUT_MP4 METRICS_LOG DURATION_SEC INTERVAL_SEC CAPTURE_TARGET FPS QUALITY NO_VIDEO
export -f run_inner

if command -v systemd-inhibit >/dev/null 2>&1; then
  systemd-inhibit \
    --what=idle:sleep:handle-lid-switch \
    --who="dark-factory" \
    --why="Autonomous Dark Factory run and screen recording" \
    bash -c 'run_inner'
else
  run_inner
fi
