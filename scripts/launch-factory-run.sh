#!/usr/bin/env bash
set -euo pipefail

# One-command autonomous run launcher for Proof-Gated Dark Factory.
# Supports four presets:
#   - 3-frontier: Coordinator & Verifier on Codex/DeepSeek proxy,
#       Builder on Antigravity ACP (gemini-4-neon-high),
#       Spec-Auditor on Codex/OpenAI subscription (gpt-6.3-astra, effort high).
#   - 3-frontier-5seat: 5-seat Verify-Then-Optimize factory (3-frontier + dedicated
#       post-verification Optimizer seat on Codex/OpenAI subscription gpt-6.3-astra, effort high,
#       with shell enabled for local benchmarking and proof-gated rollback to verified baseline).
#   - 3-frontier-swapped: Coordinator & Verifier on Codex/DeepSeek proxy,
#       Builder on Codex/OpenAI subscription (gpt-6.3-astra, effort high),
#       Spec-Auditor on Antigravity ACP (gemini-4-neon-high).
#   - proxy-only: All 4 seats on Codex proxy (--model-a / --model-b).
#
# Fresh-seat-home option:
#   --fresh-seat-homes writes per-run isolated seat homes
#   ($HOME/.codex-df-<run-id>, $HOME/.codex-df-chatgpt-<run-id>,
#    $HOME/.gemini-df-builder-<run-id>) instead of reusing practice-run homes.
#   --seat-home-root <dir> changes the parent directory (default: $HOME).
#   Explicit --codex-home/--chatgpt-codex-home/--agy-gemini-dir always win.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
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
OPTIMIZER_CODEX_HOME="${HOME}/.codex-df-optimizer"
AGY_GEMINI_DIR="${HOME}/.gemini-df-builder"
CODEX_HOME_SET="0"
CHATGPT_CODEX_HOME_SET="0"
OPTIMIZER_CODEX_HOME_SET="0"
AGY_GEMINI_DIR_SET="0"
FRESH_SEAT_HOMES="0"
SEAT_HOME_ROOT="${HOME}"
PROXY_URL="http://127.0.0.1:8080/v1"
PRESET="proxy-only"
MODEL_A=""
MODEL_B=""
BUILDER_MODEL="gemini-4-neon"
BUILDER_MODEL_SET="0"
BUILDER_EFFORT=""
BUILDER_EFFORT_SET="0"
BUILDER_MANDATE_MODEL="gemini-4-neon-high"
BUILDER_MODEL_LABEL="Gemini 4 Neon (High)"
AUDITOR_MODEL="gpt-6.3-astra"
AUDITOR_MODEL_SET="0"
AUDITOR_MANDATE_MODEL="gpt-6.3-astra"
AUDITOR_MODEL_LABEL="Gemini 4 Neon (High)"
AUDITOR_EFFORT="high"
AUDITOR_EFFORT_SET="0"
OPTIMIZER_MODEL="gpt-6.3-astra"
OPTIMIZER_EFFORT="high"
ENABLE_OPTIMIZER="0"
ROOM_TITLE=""
STAGE_LIST="1 2 3 4"
SEAT_PREFIX=""
OWNER_HANDLE="grujovic.igor89"
DRY_RUN="0"
PREPARE_ONLY="0"
ALLOW_INLINE_SPEC="0"
QUOTA_PREFLIGHT="0"
SPEC_MANIFEST=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id) RUN_ID="$2"; shift 2 ;;
    --track) TRACK="$2"; shift 2 ;;
    --spec-dir) SPEC_DIR="$2"; SPEC_DIR_SET="1"; shift 2 ;;
    --scaffold-dir) SCAFFOLD_DIR="$2"; shift 2 ;;
    --harness-root) HARNESS_ROOT="$2"; shift 2 ;;
    --harness-python) HARNESS_PYTHON="$2"; HARNESS_PYTHON_SET="1"; shift 2 ;;
    --upstreams) UPSTREAMS_FILE="$2"; shift 2 ;;
    --codex-home) CODEX_HOME_DIR="$2"; CODEX_HOME_SET="1"; shift 2 ;;
    --chatgpt-codex-home) CHATGPT_CODEX_HOME="$2"; CHATGPT_CODEX_HOME_SET="1"; shift 2 ;;
    --optimizer-codex-home) OPTIMIZER_CODEX_HOME="$2"; OPTIMIZER_CODEX_HOME_SET="1"; shift 2 ;;
    --agy-gemini-dir) AGY_GEMINI_DIR="$2"; AGY_GEMINI_DIR_SET="1"; shift 2 ;;
    --seat-home-root) SEAT_HOME_ROOT="$2"; shift 2 ;;
    --fresh-seat-homes) FRESH_SEAT_HOMES="1"; shift 1 ;;
    --proxy-url) PROXY_URL="$2"; shift 2 ;;
    --preset) PRESET="$2"; shift 2 ;;
    --model-a) MODEL_A="$2"; shift 2 ;;
    --model-b) MODEL_B="$2"; shift 2 ;;
    --builder-model) BUILDER_MODEL="$2"; BUILDER_MODEL_SET="1"; shift 2 ;;
    --builder-effort) BUILDER_EFFORT="$2"; BUILDER_EFFORT_SET="1"; shift 2 ;;
    --auditor-model) AUDITOR_MODEL="$2"; AUDITOR_MODEL_SET="1"; shift 2 ;;
    --auditor-effort) AUDITOR_EFFORT="$2"; AUDITOR_EFFORT_SET="1"; shift 2 ;;
    --optimizer-model) OPTIMIZER_MODEL="$2"; shift 2 ;;
    --optimizer-effort) OPTIMIZER_EFFORT="$2"; shift 2 ;;
    --enable-optimizer) ENABLE_OPTIMIZER="1"; shift 1 ;;
    --room-title) ROOM_TITLE="$2"; shift 2 ;;
    --stages) STAGE_LIST="$2"; shift 2 ;;
    --seat-prefix) SEAT_PREFIX="$2"; shift 2 ;;
    --owner) OWNER_HANDLE="$2"; shift 2 ;;
    --dry-run) DRY_RUN="1"; shift 1 ;;
    --prepare-only) PREPARE_ONLY="1"; shift 1 ;;
    --allow-inline-spec) ALLOW_INLINE_SPEC="1"; shift 1 ;;
    --quota-preflight) QUOTA_PREFLIGHT="1"; shift 1 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$PRESET" in
  3-frontier|3-frontier-5seat|3-frontier-swapped|proxy-only) ;;
  *) echo "Error: --preset must be '3-frontier', '3-frontier-5seat', '3-frontier-swapped', or 'proxy-only' (got: $PRESET)" >&2; exit 2 ;;
esac
if [[ "$PRESET" == "3-frontier-5seat" ]]; then
  ENABLE_OPTIMIZER="1"
fi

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
if (( MAX_STAGES > 8 )); then
  echo "Error: maximum supported stage is 8 (got MAX_STAGES=${MAX_STAGES})" >&2
  exit 2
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

if [[ "$ALLOW_INLINE_SPEC" == "1" && ( -n "$SPEC_DIR" || -n "$TRACK" ) ]]; then
  echo "SPEC_CONFLICT: --allow-inline-spec cannot be used together with --spec-dir or --track." >&2
  exit 2
fi

if [[ -n "$SPEC_DIR" && -d "$SPEC_DIR" ]]; then
  for s in $STAGE_LIST; do
    if [[ ! -s "${SPEC_DIR}/stage-${s}.md" ]]; then
      echo "SPEC_SOURCE_MISSING: Missing or empty stage specification file: ${SPEC_DIR}/stage-${s}.md" >&2
      exit 2
    fi
  done
fi

if [[ "$PRESET" == "3-frontier" || "$PRESET" == "3-frontier-5seat" || "$PRESET" == "3-frontier-swapped" ]]; then
  MODEL_A="${MODEL_A:-deepseek-flash}"
  MODEL_B="${MODEL_B:-deepseek-flash-verifier}"
  SEAT_PREFIX="${SEAT_PREFIX:-df14}"
  if [[ "$PRESET" == "3-frontier-5seat" && "$AUDITOR_EFFORT_SET" != "1" ]]; then
    AUDITOR_EFFORT="medium"
  fi
  if [[ "$PRESET" == "3-frontier-swapped" ]]; then
    if [[ "$BUILDER_MODEL_SET" != "1" ]]; then
      BUILDER_MODEL="gpt-6.3-astra"
    fi
    if [[ "$BUILDER_EFFORT_SET" != "1" ]]; then
      BUILDER_EFFORT="high"
    fi
    BUILDER_MANDATE_MODEL="$BUILDER_MODEL"
    if [[ "$AUDITOR_MODEL_SET" != "1" ]]; then
      AUDITOR_MODEL="gemini-4-neon"
      AUDITOR_MANDATE_MODEL="gemini-4-neon-high"
      AUDITOR_MODEL_LABEL="Gemini 4 Neon (High)"
    else
      AUDITOR_MANDATE_MODEL="${AUDITOR_MODEL}-high"
    fi
  fi
else
  MODEL_A="${MODEL_A:-qwen2.5-14b}"
  MODEL_B="${MODEL_B:-qwen2.5-7b}"
  SEAT_PREFIX="${SEAT_PREFIX:-df}"
fi

if [[ -z "$RUN_ID" ]]; then
  RUN_ID="${TRACK:-run}-$(date +%Y%m%d-%H%M%S)"
fi
if [[ "$FRESH_SEAT_HOMES" == "1" ]]; then
  SEAT_HOME_ROOT="$(realpath -m "$SEAT_HOME_ROOT")"
  if [[ "$CODEX_HOME_SET" != "1" ]]; then
    CODEX_HOME_DIR="${SEAT_HOME_ROOT}/.codex-df-${RUN_ID}"
  fi
  if [[ "$CHATGPT_CODEX_HOME_SET" != "1" ]]; then
    CHATGPT_CODEX_HOME="${SEAT_HOME_ROOT}/.codex-df-chatgpt-${RUN_ID}"
  fi
  if [[ "$OPTIMIZER_CODEX_HOME_SET" != "1" ]]; then
    OPTIMIZER_CODEX_HOME="${SEAT_HOME_ROOT}/.codex-df-optimizer-${RUN_ID}"
  fi
  if [[ "$AGY_GEMINI_DIR_SET" != "1" ]]; then
    if [[ "$PRESET" == "3-frontier-swapped" ]]; then
      AGY_GEMINI_DIR="${SEAT_HOME_ROOT}/.gemini-df-auditor-${RUN_ID}"
    else
      AGY_GEMINI_DIR="${SEAT_HOME_ROOT}/.gemini-df-builder-${RUN_ID}"
    fi
  fi
fi
CODEX_HOME_DIR="$(realpath -m "$CODEX_HOME_DIR")"
CHATGPT_CODEX_HOME="$(realpath -m "$CHATGPT_CODEX_HOME")"
OPTIMIZER_CODEX_HOME="$(realpath -m "$OPTIMIZER_CODEX_HOME")"
AGY_GEMINI_DIR="$(realpath -m "$AGY_GEMINI_DIR")"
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

if [[ "$QUOTA_PREFLIGHT" == "1" && "$DRY_RUN" != "1" ]]; then
  PREFLIGHT_ARGS=(
    --agy-gemini-dir "$AGY_GEMINI_DIR"
    --codex-home "$CODEX_HOME_DIR"
    --chatgpt-codex-home "$CHATGPT_CODEX_HOME"
    --upstreams "$UPSTREAMS_FILE"
    --proxy-url "$PROXY_URL"
    --model-a "$MODEL_A"
    --model-b "$MODEL_B"
    --out "${ROOT_DIR}/logs/quota-preflight-${RUN_ID}.json"
  )
  if [[ "$FRESH_SEAT_HOMES" == "1" ]]; then
    PREFLIGHT_ARGS+=(--require-fresh-homes)
  fi
  if ! node "${ROOT_DIR}/scripts/quota-preflight.mjs" "${PREFLIGHT_ARGS[@]}"; then
    echo "QUOTA_PREFLIGHT_FAILED: refusing to start run ${RUN_ID}; see logs/quota-preflight-${RUN_ID}.json" >&2
    exit 1
  fi
fi

mkdir -p \
  "${RESULT_DIR}/mandates" \
  "${SCRATCH_DIR}/seats/coordinator" \
  "${SCRATCH_DIR}/seats/verifier" \
  "${SCRATCH_DIR}/worktrees" \
  "${SCRATCH_DIR}/auditor" \
  "${SCRATCH_DIR}/checks" \
  "${SCRATCH_DIR}/specs" \
  "${SCRATCH_DIR}/logs" \
  "${SCRATCH_DIR}/seat-wrappers"

# Seat wrappers resolve their runtime home from this run-scoped file, so a plain
# `--codex-home`/`--fresh-seat-homes` actually reaches the spawned BAND seats.
{
  printf 'DF_CODEX_HOME=%q\n' "$CODEX_HOME_DIR"
  printf 'DF_CHATGPT_CODEX_HOME=%q\n' "$CHATGPT_CODEX_HOME"
  printf 'DF_OPTIMIZER_CODEX_HOME=%q\n' "$OPTIMIZER_CODEX_HOME"
  printf 'DF_AGY_GEMINI_DIR=%q\n' "$AGY_GEMINI_DIR"
} > "${SCRATCH_DIR}/seat-homes.env"

# BAND's ACP transport does not reliably preserve --spawn-cwd for the Builder
# (Antigravity starts in its own mount directory), so the cwd-based lookup above
# is not enough there. Every seat therefore gets a tiny run-specific wrapper
# that exports the seat homes explicitly and execs the normal role wrapper.
make_seat_wrapper() {
  local name="$1"
  local base="$2"
  local role="${3:-}"
  local out="${SCRATCH_DIR}/seat-wrappers/${name}.sh"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -euo pipefail\n'
    printf 'export DF_CODEX_HOME=%q\n' "$CODEX_HOME_DIR"
    printf 'export DF_CHATGPT_CODEX_HOME=%q\n' "$CHATGPT_CODEX_HOME"
    printf 'export DF_OPTIMIZER_CODEX_HOME=%q\n' "$OPTIMIZER_CODEX_HOME"
    printf 'export DF_AGY_GEMINI_DIR=%q\n' "$AGY_GEMINI_DIR"
    if [[ -n "$role" ]]; then
      printf 'export DF_SEAT_ROLE=%q\n' "$role"
    fi
    printf 'exec %q "$@"\n' "$base"
  } > "$out"
  chmod 0755 "$out"
}
make_seat_wrapper "codex-proxy" "${ROOT_DIR}/scripts/codex-df-seat.sh"
make_seat_wrapper "codex-chatgpt" "${ROOT_DIR}/scripts/codex-df-chatgpt-seat.sh"
make_seat_wrapper "agy-builder" "${ROOT_DIR}/scripts/agy-df-builder.sh"
if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
  make_seat_wrapper "codex-optimizer" "${ROOT_DIR}/scripts/codex-df-chatgpt-seat.sh" "optimizer"
fi
if [[ "$PRESET" == "3-frontier-swapped" ]]; then
  make_seat_wrapper "codex-chatgpt-builder" "${ROOT_DIR}/scripts/codex-df-chatgpt-seat.sh" "builder"
  make_seat_wrapper "agy-auditor" "${ROOT_DIR}/scripts/agy-df-builder.sh" "spec-auditor"
fi

if [[ -n "$SPEC_DIR" && -d "$SPEC_DIR" ]]; then
  VERIFICATION_MODE="internal"
  if [[ -n "$TRACK" ]]; then
    VERIFICATION_MODE="official"
  fi
  node "${ROOT_DIR}/factory/src/spec-manifest.mjs" \
    --scratch-dir "$SCRATCH_DIR" \
    --spec-dir "$SPEC_DIR" \
    --stages "$STAGE_LIST" \
    --verification-mode "$VERIFICATION_MODE" \
    --track "$TRACK" >/dev/null
  SPEC_MANIFEST="${SCRATCH_DIR}/specs/manifest.json"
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

if [[ "$PRESET" == "3-frontier" || "$PRESET" == "3-frontier-5seat" ]]; then
  sync_mandate "${ROOT_DIR}/factory/mandates/coordinator.md"  "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"  "Codex"       "$MODEL_A"
  BUILDER_MANDATE_SRC="${ROOT_DIR}/factory/mandates/builder.md"
  if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
    BUILDER_MANDATE_SRC="${ROOT_DIR}/factory/mandates/builder-5seat.md"
  fi
  sync_mandate "$BUILDER_MANDATE_SRC" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md" "Antigravity" "$BUILDER_MANDATE_MODEL"
  sync_mandate "${ROOT_DIR}/factory/mandates/spec-auditor.md" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md" "Codex"       "$AUDITOR_MODEL"
  sync_mandate "${ROOT_DIR}/factory/mandates/verifier.md"     "${RESULT_DIR}/mandates/${VERIFIER_SEAT_NAME}.md"        "Codex"       "$MODEL_A"
  if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
    sync_mandate "${ROOT_DIR}/factory/mandates/optimizer.md"  "${RESULT_DIR}/mandates/${SEAT_PREFIX}-optimizer.md"    "Codex"       "$OPTIMIZER_MODEL"
    FACTORY_DESC="Five-seat local BAND Desktop 3-Frontier Verify-Then-Optimize multi-harness factory (\`${SEAT_PREFIX}-coordinator\` on Codex/${MODEL_A}, \`${SEAT_PREFIX}-builder\` on Antigravity/${BUILDER_MANDATE_MODEL}, \`${SEAT_PREFIX}-spec-auditor\` on Codex/${AUDITOR_MODEL}, \`${SEAT_PREFIX}-optimizer\` on Codex/${OPTIMIZER_MODEL}, \`${VERIFIER_SEAT_NAME}\` on Codex/${MODEL_A}) backed by deterministic proof-gated MCP tools (\`dfmcp_*\`) with automatic baseline rollback."
  else
    FACTORY_DESC="Four-seat local BAND Desktop 3-Frontier multi-harness factory (\`${SEAT_PREFIX}-coordinator\` on Codex/${MODEL_A}, \`${SEAT_PREFIX}-builder\` on Antigravity/${BUILDER_MANDATE_MODEL}, \`${SEAT_PREFIX}-spec-auditor\` on Codex/${AUDITOR_MODEL}, \`${VERIFIER_SEAT_NAME}\` on Codex/${MODEL_A}) backed by deterministic proof-gated MCP tools (\`dfmcp_*\`)."
  fi
elif [[ "$PRESET" == "3-frontier-swapped" ]]; then
  sync_mandate "${ROOT_DIR}/factory/mandates/coordinator.md"  "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"  "Codex"       "$MODEL_A"
  sync_mandate "${ROOT_DIR}/factory/mandates/builder.md"      "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md"      "Codex"       "$BUILDER_MANDATE_MODEL"
  sync_mandate "${ROOT_DIR}/factory/mandates/spec-auditor.md" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md" "Antigravity" "$AUDITOR_MANDATE_MODEL"
  sync_mandate "${ROOT_DIR}/factory/mandates/verifier.md"     "${RESULT_DIR}/mandates/${VERIFIER_SEAT_NAME}.md"        "Codex"       "$MODEL_A"
  FACTORY_DESC="Four-seat local BAND Desktop 3-Frontier (Swapped) multi-harness factory (\`${SEAT_PREFIX}-coordinator\` on Codex/${MODEL_A}, \`${SEAT_PREFIX}-builder\` on Codex/${BUILDER_MANDATE_MODEL}, \`${SEAT_PREFIX}-spec-auditor\` on Antigravity/${AUDITOR_MANDATE_MODEL}, \`${VERIFIER_SEAT_NAME}\` on Codex/${MODEL_A}) backed by deterministic proof-gated MCP tools (\`dfmcp_*\`)."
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

- **Team / builder:** fill in
- **Track:** \`${TRACK_LABEL}\`
- **Submitted run:** \`${RUN_ID}\` (fresh room, fresh result repository)

## How to read this repository

- \`FACTORY.md\` — factory design, seats, costs, failure handling, Exposure results
- \`mandates/\` — one file per seat, named after the seat; starts with \`Harness:\` and \`Model:\`
- \`room.json\` — the full Band room export (downloaded unchanged)
- \`usage.json\` — Codex/Claude Code token usage from \`python -m harness usage\`
- \`stage-1/\` … \`stage-4/\` — complete buildable service per stage (Dockerfile, RUN.md, source)
EOF

cat > "${RESULT_DIR}/FACTORY.md" <<EOF
# Factory Architecture & Run Notes (${RUN_ID})

${FACTORY_DESC}

## Seats & Models

- \`${SEAT_PREFIX}-coordinator\`: Codex CLI seat driving sequential stage execution (\`dfmcp_prepare\`, \`dfmcp_read_spec\`, \`dfmcp_status\`) and bounded 3-strike / recovery escalation.
- \`${SEAT_PREFIX}-builder\`: Implementation seat editing only inside \`stage-N/\` via \`dfmcp_write_file\` and creating clean forward commits via \`dfmcp_commit\`.
- \`${SEAT_PREFIX}-spec-auditor\`: Physically isolated black-box test author deriving synchronous \`pytest\`/Playwright suites via \`dfmcp_read_spec\`, \`dfmcp_write_file\`, and \`dfmcp_register_tests\`.
- \`${VERIFIER_SEAT_NAME}\`: Independent offline Docker verification & proof-gated Git release authority (\`dfmcp_verify\`, \`dfmcp_seal\`).

## How the band works

- **Generic mandates:** the four \`mandates/*.md\` files describe roles, handoff and rejection rules only; the Exposure specification and task live in the room dispatch, not in the mandates.
- **Handoff:** Coordinator sends the complete stage specification to Builder and Spec-Auditor in numbered parts; both report the committed SHA and test digest back; Coordinator forwards the complete requirements to Verifier.
- **Proof gate:** Verifier runs the offline Docker gate, cumulative public tests and the Spec-Auditor suite; a stage is sealed only for the exact \`(commit_sha, spec_tests_sha256)\` pair.
- **Human input:** fill in — one dispatch per stage (or one for all four), no steering, approvals or reruns after launch.

## Non-Codex Seat Reporting

- \`harness usage\` tracks Codex and Claude Code sessions automatically; fill in exact model ID, wall-clock duration, token/context counts, and estimated API cost for any Antigravity / external-harness seat here before submission.

## Measured Time, Spend & Verification

- Record per-stage elapsed time, \`metrics.json\` summary, \`usage.json\` totals, and clean-clone \`harness check\` / \`harness run\` verification results after completion.
- **Exposure score:** record the three held-quarter proxy measurements per stage (the judges' held quarters are not local), the stage weights 1/10 … 4/10, and any 1-second-limit quarter that scored 0.

## Failure Catch & Recovery

- Document concrete examples where blind Spec-Auditor tests or verification checks caught a bug and triggered a fix commit cleanly in the room log and Git history.
- Record what failed in earlier runs and which change was made because of it (one hypothesis per run); include what you tried that did not help.

## App quality

- Stage-2 UI: states identified by the specification, narrow and wide layout, safe DOM writes, in-flight request handling, browser checks, and maintainable module boundaries.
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
  --mcp-arg "--require-verifier-spec-read"
)
if [[ -n "$SPEC_DIR" ]]; then
  COMMON_MCP_ARGS+=(--mcp-arg "--spec-dir" --mcp-arg "$SPEC_DIR")
fi
if [[ -n "$SPEC_MANIFEST" ]]; then
  COMMON_MCP_ARGS+=(--mcp-arg "--spec-manifest" --mcp-arg "$SPEC_MANIFEST")
fi
if [[ -n "$TRACK" ]]; then
  COMMON_MCP_ARGS+=(--mcp-arg "--track" --mcp-arg "$TRACK")
fi
if [[ -n "$SCAFFOLD_DIR" ]]; then
  COMMON_MCP_ARGS+=(--mcp-arg "--scaffold-dir" --mcp-arg "$SCAFFOLD_DIR")
fi
if [[ "$ALLOW_INLINE_SPEC" == "1" ]]; then
  COMMON_MCP_ARGS+=(--mcp-arg "--allow-inline-spec")
fi
if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
  COMMON_MCP_ARGS+=(--mcp-arg "--enable-optimizer")
fi

BUILDER_TRUST_ARGS=(--trust-dir "${SCRATCH_DIR}/worktrees")
AUDITOR_TRUST_ARGS=(--trust-dir "${SCRATCH_DIR}/auditor")
for s in $(seq 1 "$MAX_STAGES"); do
  BUILDER_TRUST_ARGS+=(--trust-dir "${SCRATCH_DIR}/worktrees/stage-${s}-builder")
  AUDITOR_TRUST_ARGS+=(--trust-dir "${SCRATCH_DIR}/auditor/stage-${s}")
done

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
  "${BUILDER_TRUST_ARGS[@]}" \
  "${AUDITOR_TRUST_ARGS[@]}" >/dev/null

cat > "${CODEX_HOME_DIR}/seat-models.env" <<EOF
DF_SEAT_MODEL_A="${MODEL_A}"
DF_SEAT_MODEL_B="${MODEL_B}"
EOF

if [[ "$PRESET" == "3-frontier" || "$PRESET" == "3-frontier-5seat" || "$PRESET" == "3-frontier-swapped" ]]; then
  AGY_EXTRA_ARGS=()
  if [[ -n "$SPEC_DIR" ]]; then
    AGY_EXTRA_ARGS+=(--spec-dir "$SPEC_DIR")
  fi
  if [[ -n "$SPEC_MANIFEST" ]]; then
    AGY_EXTRA_ARGS+=(--spec-manifest "$SPEC_MANIFEST")
  fi
  if [[ -n "$TRACK" ]]; then
    AGY_EXTRA_ARGS+=(--track "$TRACK")
  fi
  if [[ -n "$SCAFFOLD_DIR" ]]; then
    AGY_EXTRA_ARGS+=(--scaffold-dir "$SCAFFOLD_DIR")
  fi
  if [[ "$ALLOW_INLINE_SPEC" == "1" ]]; then
    AGY_EXTRA_ARGS+=(--allow-inline-spec)
  fi
  if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
    AGY_EXTRA_ARGS+=(--enable-optimizer)
  fi

  if [[ "$PRESET" == "3-frontier" || "$PRESET" == "3-frontier-5seat" ]]; then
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
        "${AUDITOR_TRUST_ARGS[@]}" >/dev/null
    elif [[ "$DRY_RUN" != "1" ]]; then
      echo "Error: ${HOME}/.codex/auth.json missing for 3-frontier subscription seat" >&2
      exit 1
    fi

    # 2b. Isolated ChatGPT subscription home for Optimizer (shell ENABLED for /tmp benchmarking; isolated from auditor/checks).
    if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
      if [[ -f "${HOME}/.codex/auth.json" ]]; then
        "${ROOT_DIR}/scripts/setup-codex-home.sh" \
          --auth-mode subscription \
          --codex-home "$OPTIMIZER_CODEX_HOME" \
          --model "$OPTIMIZER_MODEL" \
          --reasoning-effort "$OPTIMIZER_EFFORT" \
          --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
          "${COMMON_MCP_ARGS[@]}" \
          --trust-dir "$RESULT_DIR" \
          "${BUILDER_TRUST_ARGS[@]}" >/dev/null
      elif [[ "$DRY_RUN" != "1" ]]; then
        echo "Error: ${HOME}/.codex/auth.json missing for 3-frontier-5seat optimizer subscription seat" >&2
        exit 1
      fi
    fi

    # 3. Isolated Antigravity ACP home for Builder.
    "${ROOT_DIR}/scripts/setup-agy-home.sh" \
      --gemini-dir "$AGY_GEMINI_DIR" \
      --model-label "$BUILDER_MODEL_LABEL" \
      --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
      --run-root "$RUN_ROOT" \
      --harness-root "$HARNESS_ROOT" \
      --harness-python "$HARNESS_PYTHON" \
      --max-stages "$MAX_STAGES" \
      --strict-roles \
      "${AGY_EXTRA_ARGS[@]}" \
      --seat-role "builder" \
      --instructions-file "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md" \
      "${BUILDER_TRUST_ARGS[@]}" >/dev/null

    cp "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md" "${SCRATCH_DIR}/worktrees/GEMINI.md"
    chmod 0644 "${SCRATCH_DIR}/worktrees/GEMINI.md"
  else
    # 2. Isolated ChatGPT subscription home for Builder (shell enabled for local benchmarks/profiling).
    if [[ -f "${HOME}/.codex/auth.json" ]]; then
      "${ROOT_DIR}/scripts/setup-codex-home.sh" \
        --auth-mode subscription \
        --codex-home "$CHATGPT_CODEX_HOME" \
        --model "$BUILDER_MODEL" \
        --reasoning-effort "$BUILDER_EFFORT" \
        --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
        "${COMMON_MCP_ARGS[@]}" \
        --trust-dir "$RESULT_DIR" \
        "${BUILDER_TRUST_ARGS[@]}" >/dev/null
    elif [[ "$DRY_RUN" != "1" ]]; then
      echo "Error: ${HOME}/.codex/auth.json missing for 3-frontier-swapped subscription seat" >&2
      exit 1
    fi

    # 3. Isolated Antigravity ACP home for Spec-Auditor (sandboxed to scratch/auditor only).
    "${ROOT_DIR}/scripts/setup-agy-home.sh" \
      --gemini-dir "$AGY_GEMINI_DIR" \
      --model-label "$AUDITOR_MODEL_LABEL" \
      --mcp-script "${ROOT_DIR}/factory/src/dark-factory-mcp.mjs" \
      --run-root "$RUN_ROOT" \
      --harness-root "$HARNESS_ROOT" \
      --harness-python "$HARNESS_PYTHON" \
      --max-stages "$MAX_STAGES" \
      --strict-roles \
      "${AGY_EXTRA_ARGS[@]}" \
      --seat-role "spec-auditor" \
      --instructions-file "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md" \
      "${AUDITOR_TRUST_ARGS[@]}" >/dev/null

    cp "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md" "${SCRATCH_DIR}/auditor/GEMINI.md"
    chmod 0644 "${SCRATCH_DIR}/auditor/GEMINI.md"
  fi
fi

if [[ "$DRY_RUN" == "1" ]]; then
  echo "DRY_RUN_OK preset=${PRESET} run_root=${RUN_ROOT} codex_home=${CODEX_HOME_DIR}"
  exit 0
fi

# Ensure local llm-proxy.mjs is healthy and isolated to this run's usage log.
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
if ! curl -fsS -X POST "${PROXY_URL%/v1}/admin/usage-log" \
  -H "Content-Type: application/json" \
  -d "{\"usageLogPath\":\"${SCRATCH_DIR}/logs/llm-usage.jsonl\"}" >/dev/null; then
  echo "PROXY_USAGE_LOG_FAILED: Could not set usageLogPath on ${PROXY_URL%/v1}/admin/usage-log" >&2
  exit 1
fi
HEALTH_JSON="$(curl -fsS "${PROXY_URL%/v1}/health" 2>/dev/null || true)"
if ! node -e 'const d = JSON.parse(process.argv[1] || "{}"); process.exit(d.usageLogPath === process.argv[2] ? 0 : 1);' "$HEALTH_JSON" "${SCRATCH_DIR}/logs/llm-usage.jsonl" 2>/dev/null; then
  echo "PROXY_USAGE_LOG_MISMATCH: Proxy /health usageLogPath did not switch to ${SCRATCH_DIR}/logs/llm-usage.jsonl" >&2
  exit 1
fi

BAND_BIN="${BAND_BIN:-${HOME}/.local/bin/band}"
DF_SEAT_READY_ATTEMPTS="${DF_SEAT_READY_ATTEMPTS:-15}"
DF_SEAT_READY_SLEEP="${DF_SEAT_READY_SLEEP:-2}"
PROXY_WRAPPER="${SCRATCH_DIR}/seat-wrappers/codex-proxy.sh"
CHATGPT_WRAPPER="${SCRATCH_DIR}/seat-wrappers/codex-chatgpt.sh"
OPTIMIZER_WRAPPER="${SCRATCH_DIR}/seat-wrappers/codex-optimizer.sh"
AGY_WRAPPER="${SCRATCH_DIR}/seat-wrappers/agy-builder.sh"
CHATGPT_BUILDER_WRAPPER="${SCRATCH_DIR}/seat-wrappers/codex-chatgpt-builder.sh"
AGY_AUDITOR_WRAPPER="${SCRATCH_DIR}/seat-wrappers/agy-auditor.sh"

band_has_handle() {
  local handle="$1"
  "$BAND_BIN" list 2>/dev/null | awk -v h="$handle" '$1 == h { found = 1 } END { exit !found }'
}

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

  if band_has_handle "$handle"; then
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
    "$BAND_BIN" agent instructions set --as "$handle" --instructions-file "$mandate_file" >/dev/null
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
  local mandate_file="${5:-}"
  local handle="${OWNER_HANDLE}/${name}"

  if band_has_handle "$handle"; then
    "$BAND_BIN" agent instructions clear --as "$handle" >/dev/null 2>&1 || true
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

if [[ "$PRESET" == "3-frontier" || "$PRESET" == "3-frontier-5seat" ]]; then
  create_or_update_codex_seat "${SEAT_PREFIX}-coordinator"  "${SCRATCH_DIR}/seats/coordinator" "inherit"      "$PROXY_WRAPPER"   "read-only"       "$MODEL_A"        ""                "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"
  create_or_update_acp_seat   "${SEAT_PREFIX}-builder"      "${SCRATCH_DIR}/worktrees"                      "$AGY_WRAPPER"                      "$BUILDER_MODEL"  "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md"
  create_or_update_codex_seat "${SEAT_PREFIX}-spec-auditor" "${SCRATCH_DIR}/auditor"           "subscription" "$CHATGPT_WRAPPER" "workspace-write" "$AUDITOR_MODEL"  "$AUDITOR_EFFORT" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md"
  create_or_update_codex_seat "${VERIFIER_SEAT_NAME}"        "${SCRATCH_DIR}/seats/verifier"    "inherit"      "$PROXY_WRAPPER"   "read-only"       "$MODEL_B"        ""                "${RESULT_DIR}/mandates/${VERIFIER_SEAT_NAME}.md"
  if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
    create_or_update_codex_seat "${SEAT_PREFIX}-optimizer"  "${SCRATCH_DIR}/worktrees"         "subscription" "$OPTIMIZER_WRAPPER" "workspace-write" "$OPTIMIZER_MODEL" "$OPTIMIZER_EFFORT" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-optimizer.md"
  fi
elif [[ "$PRESET" == "3-frontier-swapped" ]]; then
  create_or_update_codex_seat "${SEAT_PREFIX}-coordinator"  "${SCRATCH_DIR}/seats/coordinator" "inherit"      "$PROXY_WRAPPER"          "read-only"       "$MODEL_A"       ""                "${RESULT_DIR}/mandates/${SEAT_PREFIX}-coordinator.md"
  create_or_update_codex_seat "${SEAT_PREFIX}-builder"      "${SCRATCH_DIR}/worktrees"         "subscription" "$CHATGPT_BUILDER_WRAPPER" "workspace-write" "$BUILDER_MODEL" "$BUILDER_EFFORT" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-builder.md"
  create_or_update_acp_seat   "${SEAT_PREFIX}-spec-auditor" "${SCRATCH_DIR}/auditor"                          "$AGY_AUDITOR_WRAPPER"                      "$AUDITOR_MODEL" "${RESULT_DIR}/mandates/${SEAT_PREFIX}-spec-auditor.md"
  create_or_update_codex_seat "${VERIFIER_SEAT_NAME}"        "${SCRATCH_DIR}/seats/verifier"    "inherit"      "$PROXY_WRAPPER"          "read-only"       "$MODEL_B"       ""                "${RESULT_DIR}/mandates/${VERIFIER_SEAT_NAME}.md"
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

EXPECTED_HANDLES=(
  "${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator"
  "${OWNER_HANDLE}/${SEAT_PREFIX}-builder"
  "${OWNER_HANDLE}/${SEAT_PREFIX}-spec-auditor"
  "${OWNER_HANDLE}/${VERIFIER_SEAT_NAME}"
)
if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
  EXPECTED_HANDLES+=("${OWNER_HANDLE}/${SEAT_PREFIX}-optimizer")
fi

seat_is_connected() {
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

ALL_SEATS_CONNECTED="0"
LAST_BAND_LIST=""
for _ in $(seq 1 "$DF_SEAT_READY_ATTEMPTS"); do
  LAST_BAND_LIST="$("$BAND_BIN" list 2>&1 || true)"
  missing="0"
  for h in "${EXPECTED_HANDLES[@]}"; do
    if ! seat_is_connected "$LAST_BAND_LIST" "$h"; then
      missing="1"
      break
    fi
  done
  if [[ "$missing" == "0" ]]; then
    ALL_SEATS_CONNECTED="1"
    break
  fi
  sleep "$DF_SEAT_READY_SLEEP"
done

if [[ "$ALL_SEATS_CONNECTED" != "1" ]]; then
  MISSING_HANDLES=()
  for h in "${EXPECTED_HANDLES[@]}"; do
    if ! seat_is_connected "$LAST_BAND_LIST" "$h"; then
      MISSING_HANDLES+=("$h")
    fi
  done
  echo "TEAM_INCOMPLETE: Not all 4 seats are individually Connected (missing/unready: ${MISSING_HANDLES[*]})." >&2
  printf '%s\n' "$LAST_BAND_LIST" >&2
  exit 1
fi

ROOM_WITH_ARGS=(
  --with "${OWNER_HANDLE}/${SEAT_PREFIX}-builder"
  --with "${OWNER_HANDLE}/${SEAT_PREFIX}-spec-auditor"
  --with "${OWNER_HANDLE}/${VERIFIER_SEAT_NAME}"
)
if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
  ROOM_WITH_ARGS+=(--with "${OWNER_HANDLE}/${SEAT_PREFIX}-optimizer")
fi
ROOM_ID=$("$BAND_BIN" chat new \
  --as "${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator" \
  "${ROOM_WITH_ARGS[@]}")

if [[ -z "$ROOM_ID" ]]; then
  echo "ROOM_CREATE_FAILED: band chat new returned empty ROOM_ID." >&2
  exit 1
fi

"$BAND_BIN" chat add --as "${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator" "$ROOM_ID" "$OWNER_HANDLE" >/dev/null
"$BAND_BIN" room rename "$ROOM_ID" "$ROOM_TITLE" >/dev/null

PARTICIPANTS_OUT="$("$BAND_BIN" room participants "$ROOM_ID" 2>&1 || true)"
MISSING_IN_ROOM=()
for h in "${EXPECTED_HANDLES[@]}"; do
  if ! printf '%s\n' "$PARTICIPANTS_OUT" | awk -v h="$h" '$1 == h { found = 1 } END { exit !found }'; then
    MISSING_IN_ROOM+=("$h")
  fi
done
if (( ${#MISSING_IN_ROOM[@]} > 0 )); then
  echo "ROOM_PARTICIPANTS_INCOMPLETE: Missing seats in room ${ROOM_ID}: ${MISSING_IN_ROOM[*]}." >&2
  printf '%s\n' "$PARTICIPANTS_OUT" >&2
  exit 1
fi

COORD_IDS=()
while IFS= read -r cid; do
  [[ -n "$cid" ]] && COORD_IDS+=("$cid")
done < <(
  printf '%s\n' "$PARTICIPANTS_OUT" | awk -v h="${OWNER_HANDLE}/${SEAT_PREFIX}-coordinator" '
    $1 == h {
      for (i = 1; i <= NF; i++) {
        if ($i ~ /^\(?id=/) {
          sub(/^\(?id=/, "", $i)
          sub(/[,)]+$/, "", $i)
          if ($i != "") print $i
        }
      }
    }
  '
)

if (( ${#COORD_IDS[@]} != 1 )); then
  echo "COORD_ID_INVALID: Expected exactly 1 non-empty coordinator ID in room ${ROOM_ID}, found ${#COORD_IDS[@]}." >&2
  printf '%s\n' "$PARTICIPANTS_OUT" >&2
  exit 1
fi
COORD_ID="${COORD_IDS[0]}"

PROMPT_FILE="${SCRATCH_DIR}/initial-prompt.md"
TEAM_HANDLES="@${OWNER_HANDLE}/${SEAT_PREFIX}-builder, @${OWNER_HANDLE}/${SEAT_PREFIX}-spec-auditor, @${OWNER_HANDLE}/${VERIFIER_SEAT_NAME}"
OPT_PROMPT_NOTE=""
if [[ "$ENABLE_OPTIMIZER" == "1" ]]; then
  TEAM_HANDLES="${TEAM_HANDLES}, @${OWNER_HANDLE}/${SEAT_PREFIX}-optimizer"
  OPT_PROMPT_NOTE=" After Verifier passes Stage N baseline verification, Verifier hands off Stage N to @${OWNER_HANDLE}/${SEAT_PREFIX}-optimizer for proof-gated optimization before sealing (with automatic rollback to the verified baseline if optimization does not beat baseline on fresh unseen inputs or fails verification)."
fi
if [[ -n "$SPEC_MANIFEST" || -n "$SPEC_DIR" ]]; then
  cat > "$PROMPT_FILE" <<EOF
@[[${COORD_ID}]] Execute stages (${STAGE_LIST}) sequentially and autonomously with your team (${TEAM_HANDLES}).

Locked stage specifications are preloaded in the factory manifest. Start with Stage 1 only:
1. Call \`dfmcp_prepare({ stage: 1 })\` WITHOUT \`spec_text\`, then read the complete Stage N specification via \`dfmcp_read_spec({ stage: N, offset, limit: 3500 })\` ONE chunk per step until \`has_more=false\`.
2. Send the COMPLETE verbatim Stage N specification to \`@${OWNER_HANDLE}/${SEAT_PREFIX}-builder\` and \`@${OWNER_HANDLE}/${SEAT_PREFIX}-spec-auditor\` in numbered \`[Stage N Spec — Part k/M]\` \`jam_send\` messages (<= 4,000 chars each, at most 2 \`jam_send\` calls per tool-call step inside the SAME turn: one part to Builder and that same part to Spec-Auditor — NEVER reply \`Done.\` until Part M/M is sent), putting \`stage\`, \`spec_sha256\`, \`stageDir\`/\`builderSpecPath\` (Builder Part 1) and \`auditorDir\` (Auditor Part 1). NEVER write Verifier's or Optimizer's \`@handle\` inside any Builder or Spec-Auditor message, and instruct both to report initial Stage N \`commit_sha\` / \`spec_tests_sha256\` back to you.
3. Once BOTH \`commit_sha\` and \`spec_tests_sha256\` arrive for Stage N, send \`@${OWNER_HANDLE}/${VERIFIER_SEAT_NAME}\` the COMPLETE verbatim Stage N requirements by looping \`dfmcp_read_spec({ stage: N, offset, limit: 3500 })\` -> \`jam_send\` (numbered \`[Stage N Requirements — Part k/M]\` <= 3,500 spec chars, 1 part per tool-call step inside the SAME turn — NEVER reply \`Done.\` until Part M/M is sent) with BOTH \`commit_sha\`, \`spec_tests_sha256\`, \`spec_sha256\`, and \`stageDir\` on the final part so Verifier can run \`dfmcp_verify\`. Post-rejection fixes go directly Builder <-> Verifier.${OPT_PROMPT_NOTE}
4. Proceed to Stage N+1 only after Stage N is sealed. Do not ask the user questions.
EOF
else
  cat > "$PROMPT_FILE" <<EOF
@[[${COORD_ID}]] Execute stages (${STAGE_LIST}) sequentially and autonomously with your team (${TEAM_HANDLES}).

No preloaded spec files exist on disk. For each stage N, call \`dfmcp_prepare({ stage: N, spec_text: "..." })\` with the exact stage specification, transmit the complete verbatim specification to Builder and Spec-Auditor (chunked in numbered \`<= 3,500\`-char parts if long; NEVER write Verifier's or Optimizer's \`@handle\` in Builder/Spec-Auditor messages), wait for BOTH \`commit_sha\` and \`spec_tests_sha256\`, and then send Verifier the complete Stage N requirements + both hashes before verification.${OPT_PROMPT_NOTE} Proceed to Stage N+1 only after Stage N is sealed. Do not ask the user questions.
EOF
fi

"$BAND_BIN" room send "$ROOM_ID" --mention "$COORD_ID" "$(cat "$PROMPT_FILE")" >/dev/null

echo "LAUNCHED_OK preset=${PRESET} room_id=${ROOM_ID} run_root=${RUN_ROOT} coord_id=${COORD_ID}"
