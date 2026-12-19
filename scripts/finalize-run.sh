#!/usr/bin/env bash
set -euo pipefail

# Finalize a Dark Factory run into a submission-ready evidence bundle:
#   - metrics.json, usage.json, event-replay.txt
#   - archived harness report.json files
#   - checks for room.json, usage.json, README.md/FACTORY.md placeholders
#
# It deliberately does NOT invent room.json: that must be downloaded unchanged
# from the Band console. Run `judge-verify.sh` after exporting it.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUN_ROOT=""
TRACK="exposure"
HARNESS_ROOT="${ROOT_DIR}/arena/starfield-buildathon-2026"
HARNESS_PYTHON=""
HARNESS_PYTHON_SET="0"
SKIP_USAGE="0"
REQUIRE_ROOM="0"
REQUIRE_COMPLETE="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-root) RUN_ROOT="$2"; shift 2 ;;
    --track) TRACK="$2"; shift 2 ;;
    --harness-root) HARNESS_ROOT="$2"; shift 2 ;;
    --harness-python) HARNESS_PYTHON="$2"; HARNESS_PYTHON_SET="1"; shift 2 ;;
    --skip-usage) SKIP_USAGE="1"; shift 1 ;;
    --require-room) REQUIRE_ROOM="1"; shift 1 ;;
    --require-complete) REQUIRE_COMPLETE="1"; shift 1 ;;
    -h|--help)
      echo "Usage: finalize-run.sh --run-root DIR [--track exposure] [--harness-root DIR]"
      echo "       [--harness-python PATH] [--skip-usage] [--require-room] [--require-complete]"
      exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$RUN_ROOT" ]]; then
  echo "Error: --run-root is required" >&2
  exit 2
fi
RUN_ROOT="$(cd "$RUN_ROOT" && pwd)"
RESULT_DIR="${RUN_ROOT}/result"
SCRATCH_DIR="${RUN_ROOT}/scratch"
ARCHIVE_DIR="${SCRATCH_DIR}/archive"
if [[ ! -d "$RESULT_DIR" ]]; then
  echo "Error: result directory not found: $RESULT_DIR" >&2
  exit 1
fi
if [[ "$HARNESS_PYTHON_SET" == "0" ]]; then
  if [[ -x "${HARNESS_ROOT}/.venv/bin/python" ]]; then
    HARNESS_PYTHON="${HARNESS_ROOT}/.venv/bin/python"
  else
    HARNESS_PYTHON="$(command -v python3)"
  fi
fi

mkdir -p "$ARCHIVE_DIR/harness-reports"
FAILURES=0
WARNINGS=0

note() { echo "$*"; }
warn() { echo "WARN: $*" >&2; WARNINGS=$((WARNINGS + 1)); }
fail() { echo "FAIL: $*" >&2; FAILURES=$((FAILURES + 1)); }

echo "=== [1/6] metrics.json ==="
METRICS_ARGS=(--scratch-dir "$SCRATCH_DIR" --run-id "$(basename "$RUN_ROOT")" --out "${SCRATCH_DIR}/metrics.json")
if [[ -f "${SCRATCH_DIR}/logs/llm-usage.jsonl" ]]; then
  METRICS_ARGS+=(--usage-log "${SCRATCH_DIR}/logs/llm-usage.jsonl")
fi
if [[ -f "${SCRATCH_DIR}/logs/room-messages.txt" ]]; then
  METRICS_ARGS+=(--room-transcript "${SCRATCH_DIR}/logs/room-messages.txt")
fi
node "${ROOT_DIR}/factory/src/metrics-collector.mjs" "${METRICS_ARGS[@]}" >/dev/null
cp "${SCRATCH_DIR}/metrics.json" "${ARCHIVE_DIR}/metrics.json"
echo "metrics.json: OK"

echo "=== [2/6] usage.json ==="
if [[ "$SKIP_USAGE" == "1" ]]; then
  echo "usage.json: skipped"
else
  PYTHONPATH="$HARNESS_ROOT" "$HARNESS_PYTHON" -m harness usage "$RUN_ROOT" \
    --out "${RESULT_DIR}/usage.json" >/dev/null
  cp "${RESULT_DIR}/usage.json" "${ARCHIVE_DIR}/usage.json"
  echo "usage.json: OK"
fi

echo "=== [3/6] deterministic event replay ==="
if node "${ROOT_DIR}/factory/src/event-replay.mjs" --run-root "$RUN_ROOT" \
  --strict --compare-state > "${SCRATCH_DIR}/event-replay.txt" 2>&1; then
  cp "${SCRATCH_DIR}/event-replay.txt" "${ARCHIVE_DIR}/event-replay.txt"
  echo "event-replay: OK"
else
  cp "${SCRATCH_DIR}/event-replay.txt" "${ARCHIVE_DIR}/event-replay.txt" 2>/dev/null || true
  fail "event-replay --strict --compare-state failed; see ${SCRATCH_DIR}/event-replay.txt"
fi

echo "=== [4/6] archive harness reports ==="
REPORT_COUNT=0
while IFS= read -r report; do
  [[ -n "$report" ]] || continue
  base="$(basename "$(dirname "$report")")"
  cp "$report" "${ARCHIVE_DIR}/harness-reports/${base}.report.json"
  REPORT_COUNT=$((REPORT_COUNT + 1))
done < <(find "${SCRATCH_DIR}/logs" -type f -name 'report.json' 2>/dev/null | sort)
echo "harness reports archived: ${REPORT_COUNT}"
[[ "$REPORT_COUNT" -gt 0 ]] || warn "no harness report.json found under scratch/logs"

echo "=== [5/6] submission completeness ==="
if [[ -f "${RESULT_DIR}/room.json" ]]; then
  echo "room.json: present"
else
  if [[ "$REQUIRE_ROOM" == "1" ]]; then
    fail "room.json missing (export the full session from the Band console, unchanged)"
  else
    warn "room.json missing (export the full session from the Band console, unchanged)"
  fi
fi
if [[ -f "${RESULT_DIR}/usage.json" ]]; then
  echo "usage.json: present (commit it before submission)"
else
  fail "usage.json missing from result repo"
fi
for f in README.md FACTORY.md; do
  if [[ ! -s "${RESULT_DIR}/${f}" ]]; then
    fail "${f} missing or empty"
  fi
done
if grep -qE 'fill in|Record per-stage elapsed time|Document concrete examples' "${RESULT_DIR}/FACTORY.md" 2>/dev/null; then
  if [[ "$REQUIRE_COMPLETE" == "1" ]]; then
    fail "FACTORY.md still contains launch-template placeholders"
  else
    warn "FACTORY.md still contains launch-template placeholders"
  fi
fi
README_IS_TEMPLATE="0"
if [[ -f "${RESULT_DIR}/README.md" ]]; then
  if [[ "$(wc -c < "${RESULT_DIR}/README.md")" -lt 300 ]] \
    || grep -qE 'fill in|Automated submission repository for track' "${RESULT_DIR}/README.md"; then
    README_IS_TEMPLATE="1"
  fi
fi
if [[ "$README_IS_TEMPLATE" == "1" ]]; then
  if [[ "$REQUIRE_COMPLETE" == "1" ]]; then
    fail "README.md is still the launch template"
  else
    warn "README.md is still the launch template"
  fi
fi
if [[ -e "${RESULT_DIR}/manifest.md" ]]; then
  fail "manifest.md must not be inside the submission repository"
fi
if find "${RESULT_DIR}" -path "${RESULT_DIR}/.git" -prune -o -name '.git' -print | grep -q .; then
  fail "nested .git directory inside stage folders"
fi
if find "${RESULT_DIR}" -path "${RESULT_DIR}/.git" -prune -o -type l -print | grep -q .; then
  fail "symlink inside submission repository"
fi
if grep -rlE 'sk-[A-Za-z0-9]{20,}|nvapi-[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}' \
  "${RESULT_DIR}" --exclude-dir=.git 2>/dev/null | grep -q .; then
  fail "credential-shaped value in submission repository"
fi

echo "=== [6/6] git state ==="
if [[ -d "${RESULT_DIR}/.git" ]]; then
  echo "HEAD: $(git -C "$RESULT_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  echo "tags: $(git -C "$RESULT_DIR" tag --list 'stage-*-green' | tr '\n' ' ')"
  if [[ -n "$(git -C "$RESULT_DIR" status --porcelain)" ]]; then
    warn "result repository has uncommitted changes"
    git -C "$RESULT_DIR" status --short | head -20
  else
    echo "result repository clean"
  fi
else
  warn "result directory is not a git repository"
fi

{
  echo "FINALIZE ${RUN_ROOT} at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "track=${TRACK} failures=${FAILURES} warnings=${WARNINGS}"
  echo "metrics=scratch/metrics.json usage=result/usage.json replay=scratch/event-replay.txt"
  echo "harness_reports=${REPORT_COUNT}"
  echo "Note: Exposure proxy score is a separate script (scripts/exposure-score.py)."
} > "${ARCHIVE_DIR}/FINALIZE.txt"

if (( FAILURES > 0 )); then
  echo "FINALIZE_FAILED failures=${FAILURES} warnings=${WARNINGS}" >&2
  exit 1
fi
echo "FINALIZE_OK failures=0 warnings=${WARNINGS} out=${ARCHIVE_DIR}"
