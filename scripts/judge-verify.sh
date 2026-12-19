#!/usr/bin/env bash
set -euo pipefail

# One-command clean-clone Judge Simulation for Proof-Gated Dark Factory submissions.
# Simulates grading on a fresh clone:
#   1. Clean git clone (no scratch/secret/manifest contamination)
#   2. Forbidden-artifact & symlink scan
#   3. Official `python -m harness check --track <track>`
#   4. Official `python -m harness usage` + `usage.review()`
#   5. `metrics-collector.mjs` summary (stages, clauses, llm usage, ACP context usage)
#   6. Strictly offline `docker build --network=none --no-cache` per stage-*
#   7. Optional official `python -m harness run --track <track> --repo <clone> --all --mode isolated`

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
HARNESS_ROOT="${ROOT_DIR}/arena/tlv-buildathon-2026"
HARNESS_PYTHON=""
HARNESS_PYTHON_SET="0"

RUN_ROOT=""
ROOM_JSON=""
TRACK="toy"
USAGE_LOG=""
ROOM_TRANSCRIPT=""
SKIP_HARNESS_RUN="0"
KEEP_TMP="0"
STRICT_COMMITTED="0"

usage() {
  cat <<'EOF'
Usage: judge-verify.sh --run-root <dir> --room-json <path> [options]

Options:
  --run-root <dir>          Run directory containing result/ and scratch/
  --room-json <path>        Exported Band room.json path
  --track <name>            Challenge track name (default: toy)
  --harness-root <dir>      Official harness repo root (default: arena/tlv-buildathon-2026)
  --harness-python <path>   Python binary with harness dependencies
  --usage-log <path>        Optional override for llm-usage.jsonl
  --room-transcript <path>  Optional override for room-messages.txt
  --skip-harness-run        Skip official `harness run --all --mode isolated`
  --strict-committed        Fail if room.json or usage.json are missing from clean git clone
  --keep-tmp                Keep temporary /tmp/judge-clean-clone-* directory
  -h, --help                Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-root) RUN_ROOT="$2"; shift 2 ;;
    --room-json) ROOM_JSON="$2"; shift 2 ;;
    --track) TRACK="$2"; shift 2 ;;
    --harness-root) HARNESS_ROOT="$2"; shift 2 ;;
    --harness-python) HARNESS_PYTHON="$2"; HARNESS_PYTHON_SET="1"; shift 2 ;;
    --usage-log) USAGE_LOG="$2"; shift 2 ;;
    --room-transcript) ROOM_TRANSCRIPT="$2"; shift 2 ;;
    --skip-harness-run) SKIP_HARNESS_RUN="1"; shift 1 ;;
    --strict-committed) STRICT_COMMITTED="1"; shift 1 ;;
    --keep-tmp) KEEP_TMP="1"; shift 1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ "$HARNESS_PYTHON_SET" == "0" ]]; then
  if [[ -x "${HARNESS_ROOT}/.venv/bin/python" ]]; then
    HARNESS_PYTHON="${HARNESS_ROOT}/.venv/bin/python"
  else
    HARNESS_PYTHON="$(command -v python3)"
  fi
fi

if [[ -z "$RUN_ROOT" || -z "$ROOM_JSON" ]]; then
  usage >&2
  exit 2
fi

RUN_ROOT="$(cd "$RUN_ROOT" && pwd)"
ROOM_JSON="$(cd "$(dirname "$ROOM_JSON")" && pwd)/$(basename "$ROOM_JSON")"
RESULT_SRC="${RUN_ROOT}/result"
SCRATCH_SRC="${RUN_ROOT}/scratch"

if [[ ! -d "$RESULT_SRC/.git" ]]; then
  echo "Error: submission git repo not found at ${RESULT_SRC}" >&2
  exit 1
fi
if [[ ! -f "$ROOM_JSON" ]]; then
  echo "Error: room.json not found at ${ROOM_JSON}" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d /tmp/judge-clean-clone-XXXXXX)"
BUILT_IMAGES=()

cleanup() {
  for img in "${BUILT_IMAGES[@]:-}"; do
    [[ -n "$img" ]] && docker rmi -f "$img" >/dev/null 2>&1 || true
  done
  if [[ "$KEEP_TMP" != "1" ]]; then
    rm -rf "$TMP_DIR"
  else
    echo "Kept temp dir: ${TMP_DIR}"
  fi
}
trap cleanup EXIT

SUBMISSION="${TMP_DIR}/submission"
echo "=== [1/7] Clean git clone -> ${SUBMISSION} ==="
git clone --no-hardlinks --quiet "$RESULT_SRC" "$SUBMISSION"
git -C "$SUBMISSION" fetch --tags --quiet
ROOM_COMMITTED="1"
if [[ ! -f "${SUBMISSION}/room.json" ]]; then
  ROOM_COMMITTED="0"
  if [[ "$STRICT_COMMITTED" == "1" ]]; then
    echo "STRICT_COMMITTED_FAIL: room.json is not committed in ${RESULT_SRC}" >&2
    exit 1
  fi
  echo "WARN: room.json is not committed in clean clone; copying from ${ROOM_JSON} for check." >&2
  cp "$ROOM_JSON" "${SUBMISSION}/room.json"
fi
echo "Tags: $(git -C "$SUBMISSION" tag --list 'stage-*-green' | tr '\n' ' ')"

echo "=== [2/7] Forbidden-artifact & symlink hygiene scan ==="
FORBIDDEN_HITS="$(
  find "$SUBMISSION" -path "${SUBMISSION}/.git" -prune -o \
    \( -type l -o -name "manifest.md" -o -name "upstreams.json" -o -name ".env" -o -name "auth.json" -o -name "oauth_creds.json" -o -name "scratch" -o -name "__pycache__" -o -name "*.pyc" -o -name "*.pyo" -o -name ".pytest_cache" \) \
    -print
)"
if [[ -n "$FORBIDDEN_HITS" ]]; then
  echo "FAIL: forbidden artifacts or symlinks in clean submission:" >&2
  echo "$FORBIDDEN_HITS" >&2
  exit 1
fi
echo "Hygiene scan OK (0 forbidden files, 0 symlinks)"

echo "=== [3/7] Official harness check (--track ${TRACK}) ==="
PYTHONPATH="$HARNESS_ROOT" "$HARNESS_PYTHON" -m harness check --track "$TRACK" "$SUBMISSION"

echo "=== [4/7] Official harness usage & model review ==="
USAGE_OUT="${SUBMISSION}/usage.json"
USAGE_COMMITTED="1"
if [[ ! -f "$USAGE_OUT" ]]; then
  USAGE_COMMITTED="0"
  if [[ "$STRICT_COMMITTED" == "1" ]]; then
    echo "STRICT_COMMITTED_FAIL: usage.json is not committed in ${RESULT_SRC}" >&2
    exit 1
  fi
  if [[ -f "${RESULT_SRC}/usage.json" ]]; then
    echo "WARN: usage.json exists untracked in ${RESULT_SRC}; copying for check." >&2
    cp "${RESULT_SRC}/usage.json" "$USAGE_OUT"
  else
    echo "WARN: usage.json not committed in ${RESULT_SRC}; generating locally for check." >&2
    PYTHONPATH="$HARNESS_ROOT" "$HARNESS_PYTHON" -m harness usage --out "$USAGE_OUT" "$RUN_ROOT"
  fi
fi

PYTHONPATH="$HARNESS_ROOT" "$HARNESS_PYTHON" - "$SUBMISSION" "$USAGE_OUT" <<'PY'
import json
import pathlib
import sys
from harness import check, usage

root = pathlib.Path(sys.argv[1])
doc = json.loads(pathlib.Path(sys.argv[2]).read_text(encoding="utf-8"))
declared = check.declared_models(root)
rev = usage.review(doc, declared, ())
print(f"Declared models: {declared}")
print(f"Usage sessions: {doc.get('sessions', 0)}, models: {list((doc.get('models') or {}).keys())}")
print(f"Usage review: {json.dumps(rev)}")
flags = str(rev.get("model_flags") or "")
if "disallowed:" in flags:
    raise SystemExit(f"Disallowed model flagged: {flags}")
PY

echo "=== [5/7] Collect run metrics (metrics.json) ==="
if [[ -z "$ROOM_TRANSCRIPT" ]]; then
  if [[ -f "${RUN_ROOT}/room-messages.txt" ]]; then
    ROOM_TRANSCRIPT="${RUN_ROOT}/room-messages.txt"
  elif [[ -f "${SCRATCH_SRC}/logs/room-messages.txt" ]]; then
    ROOM_TRANSCRIPT="${SCRATCH_SRC}/logs/room-messages.txt"
  fi
fi
if [[ -z "$USAGE_LOG" ]]; then
  if [[ -f "${SCRATCH_SRC}/logs/llm-usage.jsonl" ]]; then
    USAGE_LOG="${SCRATCH_SRC}/logs/llm-usage.jsonl"
  elif [[ -f "${ROOT_DIR}/logs/llm-usage.jsonl" ]]; then
    USAGE_LOG="${ROOT_DIR}/logs/llm-usage.jsonl"
  fi
fi

METRICS_ARGS=(--scratch-dir "$SCRATCH_SRC" --run-id "$(basename "$RUN_ROOT")" --out "${TMP_DIR}/metrics.json")
if [[ -n "$USAGE_LOG" && -f "$USAGE_LOG" ]]; then
  METRICS_ARGS+=(--usage-log "$USAGE_LOG")
fi
if [[ -n "$ROOM_TRANSCRIPT" && -f "$ROOM_TRANSCRIPT" ]]; then
  METRICS_ARGS+=(--room-transcript "$ROOM_TRANSCRIPT")
fi
node "${ROOT_DIR}/factory/src/metrics-collector.mjs" "${METRICS_ARGS[@]}"

echo "=== [6/7] Offline docker build (--network=none --no-cache) per stage ==="
STAGE_COUNT=0
for stage_dir in "${SUBMISSION}"/stage-*; do
  [[ -d "$stage_dir" && -f "${stage_dir}/Dockerfile" ]] || continue
  stage_name="$(basename "$stage_dir")"
  img_tag="df-judge-check-${stage_name}:$$"
  BUILT_IMAGES+=("$img_tag")
  echo "Building ${stage_name} offline (--network=none --no-cache)..."
  docker build --network=none --no-cache -t "$img_tag" "$stage_dir" >/dev/null
  echo "  -> ${stage_name}: OK"
  STAGE_COUNT=$((STAGE_COUNT + 1))
done
if [[ "$STAGE_COUNT" -eq 0 ]]; then
  echo "FAIL: no stage-* directories with Dockerfile found" >&2
  exit 1
fi

HARNESS_RUN_EXECUTED="0"
HARNESS_SKIP_REASON=""

if [[ "$SKIP_HARNESS_RUN" == "1" ]]; then
  HARNESS_SKIP_REASON="skip-harness-run"
  echo "=== [7/7] Official harness run skipped (--skip-harness-run) ==="
elif [[ ! -d "${HARNESS_ROOT}/challenges/${TRACK}" ]]; then
  HARNESS_SKIP_REASON="missing-challenge-dir"
  echo "=== [7/7] Official harness run skipped (unknown challenge dir ${HARNESS_ROOT}/challenges/${TRACK}) ==="
else
  echo "=== [7/7] Official harness run (--track ${TRACK} --all --mode isolated) ==="
  PYTHONPATH="$HARNESS_ROOT" "$HARNESS_PYTHON" -m harness run \
    --track "$TRACK" \
    --repo "$SUBMISSION" \
    --all \
    --mode isolated \
    --out "${TMP_DIR}/harness-run-out"
  HARNESS_RUN_EXECUTED="1"

  SUMMARY_JSON="${TMP_DIR}/harness-run-out/summary.json"
  if [[ ! -f "$SUMMARY_JSON" ]]; then
    echo "FAIL: summary.json missing after official harness run: ${SUMMARY_JSON}" >&2
    exit 1
  fi
  PYTHONPATH="$HARNESS_ROOT" "$HARNESS_PYTHON" - "$SUMMARY_JSON" "$STAGE_COUNT" <<'PY'
import json
import pathlib
import sys

summary = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
expected_count = int(sys.argv[2])
folders = summary.get("folders") or {}
for stage_num in range(1, expected_count + 1):
    key = str(stage_num)
    entry = folders.get(key)
    if not isinstance(entry, dict):
        raise SystemExit(f"SUMMARY_STAGE_MISSING: stage-{key} missing from summary.json folders")
    claimed = entry.get("claimed") is True
    overshoot = entry.get("overshoot")
    print(f"Summary stage-{key}: claimed={claimed}, overshoot={overshoot}, share={entry.get('share')}")
    if overshoot:
        raise SystemExit(f"SUMMARY_STAGE_OVERSHOOT: stage-{key} has overshoot={overshoot}")
    if not claimed:
        raise SystemExit(f"SUMMARY_STAGE_NOT_CLAIMED: stage-{key} did not claim its stage in summary.json")
PY
fi

if [[ "$HARNESS_RUN_EXECUTED" == "1" ]]; then
  echo "JUDGE_VERIFY_OK run=$(basename "$RUN_ROOT") track=${TRACK} stages_built=${STAGE_COUNT} harness_run=executed room_committed=${ROOM_COMMITTED} usage_committed=${USAGE_COMMITTED}"
else
  echo "JUDGE_VERIFY_INCOMPLETE run=$(basename "$RUN_ROOT") track=${TRACK} stages_built=${STAGE_COUNT} harness_run=skipped reason=${HARNESS_SKIP_REASON}"
  if [[ "$HARNESS_SKIP_REASON" == "missing-challenge-dir" ]]; then
    exit 2
  fi
fi
