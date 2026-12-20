import crypto from 'node:crypto';

export const SCHEMA_VERSION = 2;

export const STAGE_STATES = Object.freeze({
  PREPARED: 'PREPARED',
  COLLECTING: 'COLLECTING',
  READY: 'READY',
  VERIFYING: 'VERIFYING',
  NEEDS_FIX: 'NEEDS_FIX',
  RECOVERY: 'RECOVERY',
  VERIFIED: 'VERIFIED',
  SEALING: 'SEALING',
  SEALED: 'SEALED',
});

export const RESULT_CODES = Object.freeze({
  PASS: 'PASS',
  TEST_FAILURE: 'TEST_FAILURE',
  BUILD_FAILURE: 'BUILD_FAILURE',
  HEALTH_FAILURE: 'HEALTH_FAILURE',
  INFRASTRUCTURE_ERROR: 'INFRASTRUCTURE_ERROR',
  TIMEOUT: 'TIMEOUT',
  INTERRUPTED: 'INTERRUPTED',
  STALE_RESULT: 'STALE_RESULT',
});

const APP_FAILURE_CODES = new Set([
  RESULT_CODES.TEST_FAILURE,
  RESULT_CODES.BUILD_FAILURE,
  RESULT_CODES.HEALTH_FAILURE,
]);

const RECOVERY_CODES = new Set([
  RESULT_CODES.INFRASTRUCTURE_ERROR,
  RESULT_CODES.TIMEOUT,
  RESULT_CODES.INTERRUPTED,
]);

const MUTABLE_INPUT_STATES = new Set([
  STAGE_STATES.PREPARED,
  STAGE_STATES.COLLECTING,
  STAGE_STATES.READY,
  STAGE_STATES.VERIFYING,
  STAGE_STATES.NEEDS_FIX,
  STAGE_STATES.RECOVERY,
  STAGE_STATES.VERIFIED,
]);

function makeTransitionError(message, code = 'INVALID_TRANSITION') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function stableSortValue(val) {
  if (val === null || val === undefined || typeof val !== 'object') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(stableSortValue);
  }
  const out = {};
  for (const key of Object.keys(val).sort()) {
    if (val[key] !== undefined) {
      out[key] = stableSortValue(val[key]);
    }
  }
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(stableSortValue(value));
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

export function normalizeCumulativeDigests(cumulativeTestDigests = {}) {
  const normalized = {};
  if (!cumulativeTestDigests || typeof cumulativeTestDigests !== 'object') {
    return normalized;
  }
  for (const key of Object.keys(cumulativeTestDigests).sort((a, b) => Number(a) - Number(b))) {
    const digest = cumulativeTestDigests[key];
    if (typeof digest === 'string' && digest.length > 0) {
      normalized[String(key)] = digest;
    }
  }
  return normalized;
}

/**
 * Compute canonical input binding object covering every artifact and challenge parameter
 * required to prove verification validity.
 */
export function computeInputBinding({
  runId = '',
  stage,
  generation = 1,
  specSha256 = null,
  candidateCommitSha = null,
  baseCommitSha = null,
  cumulativeTestDigests = {},
  verificationMode = 'internal',
  challengeTrack = null,
  harnessIdentity = null,
  harnessVersion = null,
} = {}) {
  return {
    run_id: String(runId || ''),
    stage: Number(stage),
    generation: Number(generation || 1),
    spec_sha256: specSha256 || null,
    candidate_commit_sha: candidateCommitSha || null,
    base_commit_sha: baseCommitSha || null,
    cumulative_test_digests: normalizeCumulativeDigests(cumulativeTestDigests),
    verification_mode: String(verificationMode || 'internal'),
    challenge_track: challengeTrack || null,
    harness_identity: harnessIdentity || null,
    harness_version: harnessVersion || null,
  };
}

export function bindingDigest(binding) {
  return sha256Hex(canonicalJson(binding));
}

export function isProofValidForBinding(state, binding) {
  if (!state || !state.valid_proof || !binding) return false;
  if (state.current_state !== STAGE_STATES.VERIFIED && state.current_state !== STAGE_STATES.SEALING) {
    return false;
  }
  const targetDigest = typeof binding === 'string' ? binding : bindingDigest(binding);
  return state.valid_proof.binding_digest === targetDigest;
}

export function verdictKey(commitSha, specTestsSha256) {
  return `${commitSha}::${specTestsSha256}`;
}

function hasAllRequiredInputs(state) {
  return Boolean(
    typeof state.candidate_commit_sha === 'string'
    && state.candidate_commit_sha.length > 0
    && typeof state.spec_tests_sha256 === 'string'
    && state.spec_tests_sha256.length > 0,
  );
}

function readyOrCollecting(state) {
  return hasAllRequiredInputs(state) ? STAGE_STATES.READY : STAGE_STATES.COLLECTING;
}

function cloneState(state) {
  return structuredClone(state);
}

/**
 * Create the initial persistent state for Stage N when dfmcp_prepare succeeds.
 */
export function createInitialStageState({
  runId = '',
  stage,
  generation = 1,
  specSha256 = null,
  specSource = null,
  specBytes = 0,
  baseCommitSha = null,
  candidateBranch = null,
  timestamp = new Date().toISOString(),
} = {}) {
  if (!Number.isInteger(stage) || stage < 1 || stage > 8) {
    throw makeTransitionError(`Invalid stage ${String(stage)}: expected integer 1..8`, 'INVALID_STAGE');
  }
  return {
    schema_version: SCHEMA_VERSION,
    run_id: String(runId || ''),
    stage,
    generation: Number(generation || 1),
    revision: 1,
    current_state: STAGE_STATES.PREPARED,
    spec_sha256: specSha256 || null,
    spec_source: specSource || null,
    spec_bytes: Number(specBytes || 0),
    base_commit_sha: baseCommitSha || null,
    candidate_commit_sha: null,
    candidate_branch: candidateBranch || `builder/stage-${stage}`,
    clauses_count: 0,
    test_files: [],
    spec_tests_sha256: null,
    test_snapshot_dir: null,
    test_revisions: 0,
    cumulative_test_digests: {},
    active_verification: null,
    active_seal: null,
    verification_history: [],
    verifications: {},
    valid_proof: null,
    invalidated_proofs_count: 0,
    failure_count: 0,
    consecutive_failure_count: 0,
    same_diagnosis_count: 0,
    last_failure_signature: null,
    escalation_recommended: false,
    infrastructure_error_count: 0,
    timeout_count: 0,
    recovery_count: 0,
    successful_recovery_count: 0,
    confirmed_escalation_count: 0,
    last_error: null,
    timestamps: {
      prepared_at: timestamp,
      first_input_at: null,
      candidate_updated_at: null,
      tests_updated_at: null,
      ready_at: null,
      last_verify_started_at: null,
      verified_at: null,
      sealing_started_at: null,
      sealed_at: null,
      updated_at: timestamp,
    },
    sealed: null,
  };
}

/**
 * Pure deterministic finite-state transition function.
 * Never touches filesystem, Git, Docker, or process globals.
 */
export function transition(state, event) {
  if (!state || typeof state !== 'object') {
    throw makeTransitionError('State object is required');
  }
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
    throw makeTransitionError('Event object with type is required');
  }

  const ts = event.timestamp || state.timestamps?.updated_at || new Date(0).toISOString();
  const next = cloneState(state);
  next.timestamps = { ...(next.timestamps || {}), updated_at: ts };
  let invalidatedProof = false;
  const warnings = [];

  if (state.current_state === STAGE_STATES.SEALED && event.type !== 'STAGE_SEALED_IDEMPOTENT') {
    throw makeTransitionError(
      `Stage ${state.stage} is SEALED (terminal/immutable); cannot apply event ${event.type}`,
      'STAGE_SEALED',
    );
  }

  switch (event.type) {
    case 'CANDIDATE_COMMITTED': {
      if (!MUTABLE_INPUT_STATES.has(state.current_state)) {
        throw makeTransitionError(
          `Cannot accept CANDIDATE_COMMITTED in state ${state.current_state}`,
        );
      }
      if (!event.commit_sha || typeof event.commit_sha !== 'string') {
        throw makeTransitionError('CANDIDATE_COMMITTED requires commit_sha');
      }
      const changed = next.candidate_commit_sha !== event.commit_sha;
      next.candidate_commit_sha = event.commit_sha;
      if (event.base_commit_sha) {
        next.base_commit_sha = event.base_commit_sha;
      }
      if (!next.timestamps.first_input_at) {
        next.timestamps.first_input_at = ts;
      }
      next.timestamps.candidate_updated_at = ts;

      if (changed) {
        if (next.valid_proof) {
          next.valid_proof = null;
          next.invalidated_proofs_count += 1;
          invalidatedProof = true;
        }
        next.last_error = null;
        if (next.current_state === STAGE_STATES.VERIFYING && next.active_verification) {
          next.active_verification.stale = true;
          next.active_verification.stale_reason = 'NEW_COMMIT_DURING_VERIFICATION';
          warnings.push('New candidate commit arrived while verification was running; active verification marked stale.');
        } else {
          next.current_state = readyOrCollecting(next);
          if (next.current_state === STAGE_STATES.READY && !next.timestamps.ready_at) {
            next.timestamps.ready_at = ts;
          } else if (next.current_state === STAGE_STATES.READY) {
            next.timestamps.ready_at = ts;
          }
        }
      }
      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    case 'TESTS_REGISTERED': {
      if (!MUTABLE_INPUT_STATES.has(state.current_state)) {
        throw makeTransitionError(
          `Cannot accept TESTS_REGISTERED in state ${state.current_state}`,
        );
      }
      if (!event.spec_tests_sha256 || typeof event.spec_tests_sha256 !== 'string') {
        throw makeTransitionError('TESTS_REGISTERED requires spec_tests_sha256');
      }
      const prevTestsSha = next.spec_tests_sha256;
      const digestChanged = prevTestsSha !== event.spec_tests_sha256;
      const wasPreviouslyRegistered = typeof prevTestsSha === 'string' && prevTestsSha.length > 0;
      const nextCumul = normalizeCumulativeDigests(
        event.cumulative_test_digests || {
          ...(next.cumulative_test_digests || {}),
          [String(next.stage)]: event.spec_tests_sha256,
        },
      );

      if (wasPreviouslyRegistered && digestChanged) {
        next.test_revisions += 1;
      }

      next.clauses_count = Number(event.clauses_count ?? next.clauses_count ?? 0);
      next.test_files = Array.isArray(event.test_files) ? [...event.test_files] : [...(next.test_files || [])];
      next.spec_tests_sha256 = event.spec_tests_sha256;
      if (event.test_snapshot_dir !== undefined) {
        next.test_snapshot_dir = event.test_snapshot_dir;
      }
      next.cumulative_test_digests = nextCumul;
      if (!next.timestamps.first_input_at) {
        next.timestamps.first_input_at = ts;
      }
      next.timestamps.tests_updated_at = ts;

      if (digestChanged) {
        if (next.valid_proof) {
          next.valid_proof = null;
          next.invalidated_proofs_count += 1;
          invalidatedProof = true;
        }
        next.last_error = null;
        if (next.current_state === STAGE_STATES.VERIFYING && next.active_verification) {
          next.active_verification.stale = true;
          next.active_verification.stale_reason = 'TESTS_UPDATED_DURING_VERIFICATION';
          warnings.push('Test suite updated while verification was running; active verification marked stale.');
        } else {
          next.current_state = readyOrCollecting(next);
          if (next.current_state === STAGE_STATES.READY) {
            next.timestamps.ready_at = ts;
          }
        }
      }
      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    case 'VERIFICATION_STARTED': {
      const canStart = (
        state.current_state === STAGE_STATES.READY
        || state.current_state === STAGE_STATES.NEEDS_FIX
        || (state.current_state === STAGE_STATES.RECOVERY && state.active_verification === null)
      );
      if (!canStart) {
        throw makeTransitionError(
          `Cannot start verification from state ${state.current_state}`,
        );
      }
      if (!hasAllRequiredInputs(state)) {
        throw makeTransitionError(
          `Cannot start verification without both candidate_commit_sha and spec_tests_sha256`,
          'PRECONDITION_FAILED',
        );
      }
      if (!event.attempt_id || !event.input_binding) {
        throw makeTransitionError('VERIFICATION_STARTED requires attempt_id and input_binding');
      }
      const bDigest = event.binding_digest || bindingDigest(event.input_binding);
      next.active_verification = {
        attempt_id: event.attempt_id,
        pid: event.pid ?? null,
        started_at: ts,
        last_heartbeat_at: ts,
        last_progress_at: ts,
        phase: event.phase || 'initializing',
        current_suite: null,
        current_test: null,
        elapsed_ms: 0,
        remaining_budget_ms: event.remaining_budget_ms ?? event.budgets?.total_ms ?? null,
        budgets: event.budgets || null,
        input_binding: event.input_binding,
        binding_digest: bDigest,
        docker_resources: event.docker_resources || {},
        stale: false,
        stale_reason: null,
      };
      next.current_state = STAGE_STATES.VERIFYING;
      next.timestamps.last_verify_started_at = ts;
      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    case 'VERIFICATION_HEARTBEAT': {
      if (state.current_state !== STAGE_STATES.VERIFYING || !next.active_verification) {
        throw makeTransitionError(`Cannot record heartbeat in state ${state.current_state}`);
      }
      if (event.attempt_id && event.attempt_id !== next.active_verification.attempt_id) {
        throw makeTransitionError(
          `Heartbeat attempt_id mismatch (${event.attempt_id} !== ${next.active_verification.attempt_id})`,
          'STALE_ATTEMPT',
        );
      }
      const av = next.active_verification;
      av.last_heartbeat_at = ts;
      if (event.progressed !== false) {
        av.last_progress_at = ts;
      }
      if (event.phase !== undefined) av.phase = event.phase;
      if (event.current_suite !== undefined) av.current_suite = event.current_suite;
      if (event.current_test !== undefined) av.current_test = event.current_test;
      if (event.elapsed_ms !== undefined) av.elapsed_ms = event.elapsed_ms;
      if (event.remaining_budget_ms !== undefined) av.remaining_budget_ms = event.remaining_budget_ms;
      if (event.docker_resources !== undefined) {
        av.docker_resources = { ...(av.docker_resources || {}), ...event.docker_resources };
      }
      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    case 'VERIFICATION_COMPLETED': {
      if (state.current_state !== STAGE_STATES.VERIFYING || !next.active_verification) {
        throw makeTransitionError(`Cannot complete verification from state ${state.current_state}`);
      }
      const av = next.active_verification;
      if (event.attempt_id && event.attempt_id !== av.attempt_id) {
        throw makeTransitionError(
          `Completion attempt_id mismatch (${event.attempt_id} !== ${av.attempt_id})`,
          'STALE_ATTEMPT',
        );
      }

      const rawResultCode = event.result_code || RESULT_CODES.INFRASTRUCTURE_ERROR;
      const bindingMatches = !event.current_binding_digest || event.current_binding_digest === av.binding_digest;
      const isStale = Boolean(av.stale || !bindingMatches || rawResultCode === RESULT_CODES.STALE_RESULT);
      const effectiveCode = isStale ? RESULT_CODES.STALE_RESULT : rawResultCode;
      const isPass = effectiveCode === RESULT_CODES.PASS;

      const durationMs = Number(event.duration_ms ?? av.elapsed_ms ?? 0);
      const attemptBinding = av.input_binding || {};
      const commitSha = attemptBinding.candidate_commit_sha || next.candidate_commit_sha;
      const testsSha = attemptBinding.cumulative_test_digests?.[String(next.stage)] || next.spec_tests_sha256;

      const historyEntry = {
        attempt_id: av.attempt_id,
        started_at: av.started_at,
        completed_at: ts,
        duration_ms: durationMs,
        commit_sha: commitSha,
        spec_tests_sha256: testsSha,
        binding_digest: av.binding_digest,
        raw_result_code: rawResultCode,
        result_code: effectiveCode,
        ok: isPass,
        stale: isStale,
        stale_reason: av.stale_reason || (!bindingMatches ? 'INPUT_BINDING_CHANGED' : null),
        failure_phase: event.failure_phase || null,
        network_isolated: Boolean(event.network_isolated),
        health_ready_ms: event.health_ready_ms ?? null,
        suites: Array.isArray(event.suites) ? event.suites : [],
        official_harness: event.official_harness ?? null,
        distilled_logs: event.distilled_logs || '',
        diagnosis: event.diagnosis ?? null,
      };

      next.active_verification = null;
      next.verification_history = [...(next.verification_history || []), historyEntry];

      if (!isStale && commitSha && testsSha) {
        next.verifications = {
          ...(next.verifications || {}),
          [verdictKey(commitSha, testsSha)]: {
            ok: isPass,
            stage: next.stage,
            attempt_id: av.attempt_id,
            commit_sha: commitSha,
            spec_tests_sha256: testsSha,
            binding_digest: av.binding_digest,
            result_code: effectiveCode,
            verified_at: ts,
            duration_ms: durationMs,
            network_isolated: Boolean(event.network_isolated),
            health_ready_ms: event.health_ready_ms ?? null,
            failure_phase: event.failure_phase || null,
            suites: historyEntry.suites,
            official_harness: historyEntry.official_harness,
            distilled_logs: historyEntry.distilled_logs,
            diagnosis: historyEntry.diagnosis,
          },
        };
      }

      if (isStale) {
        if (next.valid_proof) {
          next.valid_proof = null;
          invalidatedProof = true;
        }
        if (rawResultCode === RESULT_CODES.PASS) {
          next.invalidated_proofs_count += 1;
        }
        next.last_error = {
          code: RESULT_CODES.STALE_RESULT,
          phase: 'stale_inputs',
          message: `Verification ${av.attempt_id} finished for outdated inputs (${historyEntry.stale_reason || 'STALE'}). Re-run dfmcp_verify against current inputs.`,
          at: ts,
        };
        next.current_state = readyOrCollecting(next);
      } else if (isPass) {
        next.valid_proof = {
          attempt_id: av.attempt_id,
          binding_digest: av.binding_digest,
          input_binding: attemptBinding,
          verified_at: ts,
          commit_sha: commitSha,
          spec_tests_sha256: testsSha,
          cumulative_test_digests: attemptBinding.cumulative_test_digests || {},
          verification_mode: attemptBinding.verification_mode || 'internal',
          challenge_track: attemptBinding.challenge_track || null,
          harness_identity: attemptBinding.harness_identity || null,
          harness_version: attemptBinding.harness_version || null,
          network_isolated: Boolean(event.network_isolated),
          health_ready_ms: event.health_ready_ms ?? null,
          suites: historyEntry.suites,
          official_harness: historyEntry.official_harness,
        };
        next.consecutive_failure_count = 0;
        next.same_diagnosis_count = 0;
        next.last_failure_signature = null;
        next.escalation_recommended = false;
        next.last_error = null;
        next.timestamps.verified_at = ts;
        next.current_state = STAGE_STATES.VERIFIED;
      } else if (APP_FAILURE_CODES.has(effectiveCode)) {
        next.valid_proof = null;
        next.failure_count += 1;
        next.consecutive_failure_count += 1;
        const diagTests = Array.isArray(event.diagnosis?.failing_tests)
          ? event.diagnosis.failing_tests.slice(0, 3).join(',')
          : '';
        const failureSig = `${effectiveCode}:${event.failure_phase || ''}:${event.diagnosis?.category || ''}:${diagTests}`;
        const sameAsPrev = next.last_failure_signature === failureSig;
        next.same_diagnosis_count = sameAsPrev ? (next.same_diagnosis_count || 0) + 1 : 1;
        next.last_failure_signature = failureSig;
        next.escalation_recommended = next.consecutive_failure_count >= 3 || next.same_diagnosis_count >= 3;
        next.last_error = {
          code: effectiveCode,
          phase: event.failure_phase || null,
          message: event.error || historyEntry.distilled_logs || `${effectiveCode} during verification`,
          at: ts,
        };
        next.current_state = STAGE_STATES.NEEDS_FIX;
      } else if (RECOVERY_CODES.has(effectiveCode)) {
        // Timeouts and infrastructure/interrupt errors MUST NOT count as application failures.
        next.valid_proof = null;
        if (effectiveCode === RESULT_CODES.TIMEOUT) {
          next.timeout_count += 1;
        } else {
          next.infrastructure_error_count += 1;
        }
        next.recovery_count += 1;
        next.last_error = {
          code: effectiveCode,
          phase: event.failure_phase || 'watchdog',
          message: event.error || `${effectiveCode}: verification did not complete cleanly`,
          at: ts,
        };
        next.current_state = STAGE_STATES.RECOVERY;
      } else {
        throw makeTransitionError(`Unknown verification result_code: ${effectiveCode}`);
      }

      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    case 'RECOVERY_RECONCILED': {
      const canReconcile = (
        state.current_state === STAGE_STATES.RECOVERY
        || state.current_state === STAGE_STATES.VERIFYING
        || state.current_state === STAGE_STATES.SEALING
      );
      if (!canReconcile) {
        throw makeTransitionError(
          `Cannot apply RECOVERY_RECONCILED in state ${state.current_state}`,
        );
      }

      if (state.current_state === STAGE_STATES.VERIFYING && next.active_verification) {
        const av = next.active_verification;
        const reasonCode = event.result_code || RESULT_CODES.INTERRUPTED;
        if (reasonCode === RESULT_CODES.TIMEOUT) {
          next.timeout_count += 1;
        } else {
          next.infrastructure_error_count += 1;
        }
        next.recovery_count += 1;
        next.verification_history = [
          ...(next.verification_history || []),
          {
            attempt_id: av.attempt_id,
            started_at: av.started_at,
            completed_at: ts,
            duration_ms: Number(event.duration_ms ?? av.elapsed_ms ?? 0),
            commit_sha: av.input_binding?.candidate_commit_sha || next.candidate_commit_sha,
            spec_tests_sha256: av.input_binding?.cumulative_test_digests?.[String(next.stage)] || next.spec_tests_sha256,
            binding_digest: av.binding_digest,
            raw_result_code: reasonCode,
            result_code: reasonCode,
            ok: false,
            stale: Boolean(av.stale),
            stale_reason: av.stale_reason || null,
            failure_phase: 'watchdog_recovery',
            network_isolated: false,
            health_ready_ms: null,
            suites: [],
            official_harness: null,
            distilled_logs: event.reason || `Reconciled stale verification ${av.attempt_id} (${reasonCode})`,
            diagnosis: null,
          },
        ];
        next.active_verification = null;
      } else if (state.current_state === STAGE_STATES.SEALING) {
        next.recovery_count += 1;
      }

      next.active_seal = null;
      next.successful_recovery_count += 1;
      if (event.reason) {
        next.last_error = {
          code: event.result_code || RESULT_CODES.INTERRUPTED,
          phase: 'recovery',
          message: event.reason,
          at: ts,
        };
      }
      if (state.current_state === STAGE_STATES.SEALING && event.binding && isProofValidForBinding(state, event.binding)) {
        next.current_state = STAGE_STATES.VERIFIED;
      } else {
        next.valid_proof = null;
        next.current_state = readyOrCollecting(next);
      }
      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    case 'SEALING_STARTED': {
      if (state.current_state !== STAGE_STATES.VERIFIED) {
        throw makeTransitionError(
          `Cannot start sealing from state ${state.current_state} (must be VERIFIED)`,
          'PROOF_REQUIRED',
        );
      }
      if (!event.binding || !isProofValidForBinding(state, event.binding)) {
        throw makeTransitionError(
          'Cannot seal without a valid passing proof matching all current inputs',
          'PROOF_REQUIRED',
        );
      }
      next.current_state = STAGE_STATES.SEALING;
      next.active_seal = event.active_seal || null;
      next.timestamps.sealing_started_at = ts;
      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    case 'SEALING_FAILED': {
      if (state.current_state !== STAGE_STATES.SEALING) {
        throw makeTransitionError(`Cannot fail sealing from state ${state.current_state}`);
      }
      const isHygiene = event.code === 'SEAL_HYGIENE_FAILED';
      next.active_seal = null;
      next.last_error = {
        code: event.code || 'SEAL_FAILED',
        phase: 'seal',
        message: event.error || 'Sealing failed',
        at: ts,
      };
      if (isHygiene) {
        next.valid_proof = null;
        next.failure_count += 1;
        next.consecutive_failure_count += 1;
        next.current_state = STAGE_STATES.NEEDS_FIX;
      } else {
        next.infrastructure_error_count += 1;
        next.recovery_count += 1;
        next.current_state = STAGE_STATES.RECOVERY;
      }
      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    case 'STAGE_SEALED': {
      if (state.current_state !== STAGE_STATES.SEALING) {
        throw makeTransitionError(`Cannot complete STAGE_SEALED from state ${state.current_state}`);
      }
      if (!event.main_commit_sha || !event.tag) {
        throw makeTransitionError('STAGE_SEALED requires main_commit_sha and tag');
      }
      next.sealed = {
        mainCommitSha: event.main_commit_sha,
        main_commit_sha: event.main_commit_sha,
        candidate_commit_sha: event.candidate_commit_sha || next.candidate_commit_sha,
        tag: event.tag,
        spec_tests_sha256: event.spec_tests_sha256 || next.spec_tests_sha256,
        cumulative_test_digests: normalizeCumulativeDigests(
          event.cumulative_test_digests || next.cumulative_test_digests,
        ),
        binding_digest: next.valid_proof?.binding_digest || event.binding_digest || null,
        attempt_id: next.valid_proof?.attempt_id || event.attempt_id || null,
        sealed_at: ts,
      };
      next.active_seal = null;
      next.consecutive_failure_count = 0;
      next.same_diagnosis_count = 0;
      next.last_failure_signature = null;
      next.escalation_recommended = false;
      next.timestamps.sealed_at = ts;
      next.last_error = null;
      next.current_state = STAGE_STATES.SEALED;
      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    case 'ESCALATION_RECORDED': {
      next.confirmed_escalation_count += 1;
      next.revision += 1;
      return { state: next, invalidatedProof, warnings };
    }

    default:
      throw makeTransitionError(`Unsupported transition event type: ${event.type}`);
  }
}

/**
 * Determine role-appropriate allowed MCP actions for the stage's current state.
 */
export function getAllowedActions(state, seatRole, { maxStages = 4 } = {}) {
  const role = String(seatRole || '').trim().toLowerCase();
  if (!state) {
    if (role === 'coordinator') return ['dfmcp_prepare', 'dfmcp_status'];
    if (role === 'all' || role === '') return ['dfmcp_prepare', 'dfmcp_status'];
    return ['dfmcp_status'];
  }
  const s = state.current_state;
  const actions = new Set(['dfmcp_status', 'dfmcp_read_spec']);

  if (s === STAGE_STATES.SEALED) {
    if (role === 'coordinator' && state.stage < maxStages) actions.add('dfmcp_prepare');
    return [...actions];
  }

  if (role === 'coordinator' || role === 'all') {
    if (s === STAGE_STATES.PREPARED) actions.add('dfmcp_prepare');
  }
  if (role === 'builder' || role === 'all') {
    if ([
      STAGE_STATES.PREPARED,
      STAGE_STATES.COLLECTING,
      STAGE_STATES.READY,
      STAGE_STATES.NEEDS_FIX,
      STAGE_STATES.RECOVERY,
      STAGE_STATES.VERIFIED,
    ].includes(s)) {
      actions.add('dfmcp_write_file');
      actions.add('dfmcp_commit');
    }
  }
  if (role === 'spec-auditor' || role === 'all') {
    if ([
      STAGE_STATES.PREPARED,
      STAGE_STATES.COLLECTING,
      STAGE_STATES.READY,
      STAGE_STATES.NEEDS_FIX,
      STAGE_STATES.RECOVERY,
      STAGE_STATES.VERIFIED,
    ].includes(s)) {
      actions.add('dfmcp_write_file');
      actions.add('dfmcp_register_tests');
    }
  }
  if (role === 'optimizer' || role === 'all') {
    const optStatus = state.optimization?.status || null;
    if (['PENDING', 'CANDIDATE_COMMITTED', 'NEEDS_FIX'].includes(optStatus)) {
      actions.add('dfmcp_write_file');
      actions.add('dfmcp_commit');
      actions.add('dfmcp_complete_optimization');
    }
  }
  if (role === 'verifier' || role === 'all') {
    if (s === STAGE_STATES.READY || s === STAGE_STATES.NEEDS_FIX || s === STAGE_STATES.RECOVERY) {
      actions.add('dfmcp_verify');
    } else if (s === STAGE_STATES.VERIFIED || s === STAGE_STATES.SEALING) {
      if (state.optimization?.status !== 'PENDING') {
        actions.add('dfmcp_seal');
      }
    }
  }
  return [...actions];
}
