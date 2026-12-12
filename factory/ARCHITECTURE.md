# Proof-Gated Dark Factory — Architecture & Operations Reference

## 1. Final Architecture

Preserves the 4-seat BAND Desktop autonomous workflow (`coordinator`, `builder`, `spec-auditor`, `verifier`) backed by role-scoped local STDIO MCP tools (`factory/src/dark-factory-mcp.mjs`), deterministic finite state transitions (`factory/src/stage-state-machine.mjs`), immutable test suite snapshots, append-only event sourcing (`factory/src/event-log.mjs`), watchdog-bounded offline Docker verification (`factory/src/docker-offline-gate.mjs`), and crash-recoverable Git sealing (`factory/src/stage-workspace.mjs`).

```text
BAND Room (4 autonomous seats)
  ├── Coordinator   (DF_SEAT_ROLE=coordinator, shell disabled)  -> dfmcp_prepare, dfmcp_status, dfmcp_read_spec
  ├── Builder       (DF_SEAT_ROLE=builder, isolated worktree)   -> dfmcp_write_file, dfmcp_commit, dfmcp_status, dfmcp_read_spec
  ├── Spec-Auditor  (DF_SEAT_ROLE=spec-auditor, blind/no shell) -> dfmcp_write_file, dfmcp_register_tests, dfmcp_status, dfmcp_read_spec
  └── Verifier      (DF_SEAT_ROLE=verifier, release authority)  -> dfmcp_verify, dfmcp_seal, dfmcp_status, dfmcp_read_spec
         │
         ▼ (short atomic locks around scratch/stage-N-state.json + scratch/events.jsonl; zero locks held during Docker)
   offline Docker gate (--network=none build + --internal pytest runner + watchdog budgets)
         │
         ▼ (re-validates canonical input binding_digest before merge & immutable git tag)
   result/ main + stage-N-green + scratch/MEMORY.md + scratch/metrics.json
```

---

## 2. Deterministic Stage State Machine (`factory/src/stage-state-machine.mjs`)

Pure `transition(state, event)` over `SCHEMA_VERSION = 2`:

### States (`STAGE_STATES`)
- **`PREPARED`** — Stage workspace initialized, verbatim spec persisted (`spec_sha256`), awaiting Builder commit and Spec-Auditor tests.
- **`COLLECTING`** — One input (`candidate_commit_sha` OR `spec_tests_sha256`) received; waiting for the second. Commit-before-tests and tests-before-commit are equally accepted.
- **`READY`** — Both candidate commit SHA and registered cumulative test suites (`1..N`) present and valid for verification.
- **`VERIFYING`** — Immutable `input_binding` reserved with unique `attempt_id` and `pid`. Any new commit or test registration during `VERIFYING` sets `active_verification.stale = true` so the finished result becomes `STALE_RESULT` and can never authorize sealing.
- **`NEEDS_FIX`** — Application failure (`TEST_FAILURE`, `BUILD_FAILURE`, `HEALTH_FAILURE`, or `SEAL_HYGIENE_FAILED`). New commit or test update returns cleanly to `READY`.
- **`RECOVERY`** — Non-application failure (`TIMEOUT`, `INFRASTRUCTURE_ERROR`, `INTERRUPTED`). Never increments `failure_count`. Reconciles orphan Docker containers and retries up to `maxRecoveries`.
- **`VERIFIED`** — Passing proof (`valid_proof`) bound to `binding_digest` covering `{ run_id, stage, generation, spec_sha256, candidate_commit_sha, base_commit_sha, cumulative_test_digests, verification_mode, challenge_track, harness_identity, harness_version }`. Any input mutation immediately invalidates `valid_proof`.
- **`SEALING`** — Transient state while `sealStageToMain` verifies detached candidate hygiene, performs `--no-ff` merge onto `main`, and creates non-forced immutable `stage-N-green` tag.
- **`SEALED`** — Terminal and immutable. No further mutations accepted; Stage `N + 1` requires Stage `N` to be `SEALED` with `stage-N-green` on `main`.

### Result Codes (`RESULT_CODES`)
`PASS`, `TEST_FAILURE`, `BUILD_FAILURE`, `HEALTH_FAILURE`, `INFRASTRUCTURE_ERROR`, `TIMEOUT`, `INTERRUPTED`, `STALE_RESULT`.

---

## 3. MCP Tool Contracts & RBAC

| Tool | Allowed Roles | Arguments | Behavior & Guarantees |
| --- | --- | --- | --- |
| `dfmcp_prepare` | `coordinator` | `{ stage, spec_text? }` | Verifies Stage `N-1` `SEALED` + `stage-(N-1)-green`. Persists verbatim spec in `scratch/specs/stage-N.md`. Idempotent resume preserves WIP/tests/history on matching `spec_sha256`; returns `SPEC_CONFLICT` on mismatch. |
| `dfmcp_write_file` | `builder`, `spec-auditor` | `{ stage, path, content }` | Atomic write inside role-scoped dir (`stage-N/` vs `auditor/stage-N/checks/`). Blocks `..`, symlinks, `.git`, fabricated `stage-N-spec.md`, and sealed stages. |
| `dfmcp_commit` | `builder` | `{ stage, summary }` | Validates submission hygiene inside `stage-N/`, commits on `builder/stage-N` (idempotent if clean HEAD matches current candidate), transitions FSM, invalidates any prior proof. |
| `dfmcp_register_tests` | `spec-auditor` | `{ stage, clauses_count }` | Static pytest checks (`py_compile`, synchronous `def test_*`, min 2 tests / 3 asserts, `BASE_URL`, no `pytest.skip`, Playwright `expect` import guard), saves immutable read-only file snapshot under `scratch/checks/snapshots/stage-N/<sha>/`, updates cumulative digests. |
| `dfmcp_verify` | `verifier` | `{ stage, commit_sha, spec_tests_sha256? }` | Fails closed on missing cumulative `1..N` tests, incompatible official harness, outdated commits (`STALE_COMMIT`), mismatched tests (`STALE_TESTS`), or active overlap (`VERIFICATION_IN_PROGRESS`). Releases lock during Docker run; discards `STALE_RESULT` if inputs changed mid-run. |
| `dfmcp_seal` | `verifier` | `{ stage, commit_sha, spec_tests_sha256 }` | Revalidates full `binding_digest` against current inputs. Recoverable after crash between merge and tag creation; never force-overwrites existing `stage-N-green` (`TAG_EXISTS`); idempotent once `SEALED`; updates `scratch/MEMORY.md` without duplicates. |
| `dfmcp_status` | All valid roles | `{ stage? }` | Role-scoped recovery view: state, readiness, artifact SHAs, verification progress, retries, sanitized `last_error`, `allowed_actions`, `next_action`, `stages_overview`. Hides test filenames from `builder`. |
| `dfmcp_read_spec` | All valid roles | `{ stage, offset?, limit? }` | Unicode-code-point paginated reader (`limit` `1..65536`, default `8192`) returning exact `spec_sha256` and `has_more`/`next_offset`. |

- Unknown roles (`DF_SEAT_ROLE` not in `{coordinator, builder, spec-auditor, verifier}`, or unset/`all` when `DF_STRICT_ROLES=1` / `NODE_ENV=production`) fail closed with empty `tools/list` and `ROLE_FORBIDDEN`.
- `scripts/codex-df-seat.sh` and `scripts/codex-df-chatgpt-seat.sh` enforce `-c features.shell_tool=false` for non-Builder roles (`coordinator`, `spec-auditor`, `verifier`) while keeping `builder` capable inside its worktree.

---

## 4. Watchdog & Crash Recovery Procedures

1. **Active Verification Overlap / Dead Process:**
   - Each `dfmcp_verify` reserves `active_verification` with `attempt_id`, `pid`, `started_at`, `last_heartbeat_at`, `budgets`, and tracked `docker_resources`.
   - A subsequent `dfmcp_verify` rejects live overlapping runs with `VERIFICATION_IN_PROGRESS`. If the owning `pid` died or total budget expired, Verifier reconciles Docker containers (`reconcileDockerResources`), logs `RECOVERY_RECONCILED`, and proceeds safely up to `maxRecoveries` (default `3`).
2. **Docker Timeout / Signal Termination:**
   - `docker-offline-gate.mjs` names/labels every runner (`df-run-<suffix>-s<k>`), probe (`df-probe-<suffix>-*`), service (`df-svc-<suffix>`), and internal network (`df-gate-<suffix>`). Both `finally` and `SIGINT`/`SIGTERM`/`SIGHUP` handlers force-remove every tracked resource.
3. **Interrupted Sealing Recovery:**
   - If a crash occurred after `git merge --no-ff` on `main` but before `git tag` or state persistence, calling `dfmcp_seal` with the verified `(commit_sha, spec_tests_sha256)` detects `HEAD^2 == verifiedSha` in `sealStageToMain`, completes the immutable tag without duplicating merges, writes `MEMORY.md` idempotently, and seals Stage `N`.

---

## 5. Event Replay, Metrics & Dashboard Commands

Run inside `/home/gru/Projects/Dark-Factory/factory`:

- **Deterministic Event Replay (CLI):**
  ```bash
  npm run replay -- --run-root ../runs/<run-id> --strict --compare-state
  # or directly:
  node src/event-replay.mjs --events ../runs/<run-id>/scratch/events.jsonl --strict --json
  ```
- **Live Terminal Dashboard (Read-Only):**
  ```bash
  npm run dashboard -- --run-root ../runs/<run-id> --watch --interval-ms 1000
  ```
- **Metrics Collector (`metrics.json`):**
  ```bash
  npm run metrics -- --scratch-dir ../runs/<run-id>/scratch --run-id <run-id>
  ```

---

## 6. Configuration Options (`dark-factory-mcp.mjs`)

| Env Var | CLI Flag | Default | Purpose |
| --- | --- | --- | --- |
| `DF_RUN_ROOT` | `--run-root` | *(required)* | Isolated run root containing `result/` & `scratch/` |
| `DF_SEAT_ROLE` | `--role` | `""` | Role RBAC (`coordinator`, `builder`, `spec-auditor`, `verifier`) |
| `DF_STRICT_ROLES` | `--strict-roles` | `0` (`1` in prod) | Fail closed if `DF_SEAT_ROLE` is unset or `all` |
| `DF_VERIFICATION_MODE` | `--verification-mode` | `official` if `--track`, else `internal` | Selects internal-only vs official harness verification |
| `DF_TRACK` | `--track` | `""` | Official challenge track (`toy`, `dispatch`, etc.) |
| `DF_HARNESS_ROOT` | `--harness-root` | `""` | Path to official harness repo |
| `DF_HARNESS_PYTHON` | `--harness-python` | `python3` | Python binary inside harness `.venv` |
| `DF_BUILD_TIMEOUT_SEC` | `--build-timeout-sec` | `180` | Docker `--network=none` build budget |
| `DF_START_TIMEOUT_SEC` | `--start-timeout-sec` | `60` | Container creation budget |
| `DF_HEALTH_TIMEOUT_SEC` | `--health-timeout-sec` | `60` | `/health` readiness budget |
| `DF_SUITE_TIMEOUT_SEC` | `--suite-timeout-sec` | `180` | Per-suite pytest execution budget |
| `DF_OFFICIAL_TIMEOUT_SEC` | `--official-timeout-sec` | `180` | Official `harness run` budget |
| `DF_VERIFY_TIMEOUT_SEC` | `--verify-timeout-sec` | `480` | Total verification deadline (inside 600s Codex MCP timeout) |
| `DF_HEARTBEAT_INTERVAL_MS` | `--heartbeat-ms` | `5000` | Progress/heartbeat checkpoint interval |
| `DF_MAX_RECOVERIES` | `--max-recoveries` | `3` | Bounded retry cap from `RECOVERY` |

---

## 7. Known Limitations

- **BAND Desktop ACP seat (`df14-builder`):** `band` CLI refuses `agent instructions set` on `acp` seats; Builder mandate is delivered via isolated `~/.gemini-df-builder/config/GEMINI.md` and `scratch/worktrees/GEMINI.md`, and sandboxed via `agy acp --sandbox` + `allowNonWorkspaceAccess: false`.
- **Single-stage concurrency per stage:** Only one `VERIFYING` job per stage runs at a time; overlapping `dfmcp_verify` calls intentionally return `VERIFICATION_IN_PROGRESS`.
- **Legacy v1 runs:** Archived runs executed before `schema_version = 2` lack `events.jsonl`; `metrics-collector.mjs` falls back seamlessly to v1 `stage-*-state.json` and `MEMORY.md` while new runs record full v2 telemetry.
