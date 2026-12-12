import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RESULT_CODES,
  STAGE_STATES,
  bindingDigest,
  computeInputBinding,
  createInitialStageState,
  getAllowedActions,
  isProofValidForBinding,
  transition,
} from '../src/stage-state-machine.mjs';

test('pure stage-state-machine supports both commit-first and tests-first order and rejects SEALED mutations', () => {
  const s1 = createInitialStageState({
    runId: 'r1',
    stage: 1,
    specSha256: 'spec1',
    baseCommitSha: 'base0',
    timestamp: '2026-12-12T10:00:00.000Z',
  });
  assert.equal(s1.current_state, STAGE_STATES.PREPARED);

  // Order A: commit first, then tests
  const afterCommit = transition(s1, {
    type: 'CANDIDATE_COMMITTED',
    commit_sha: 'cand1',
    timestamp: '2026-12-12T10:00:05.000Z',
  });
  assert.equal(afterCommit.state.current_state, STAGE_STATES.COLLECTING);
  const afterTests = transition(afterCommit.state, {
    type: 'TESTS_REGISTERED',
    spec_tests_sha256: 'tests1',
    clauses_count: 5,
    test_files: ['test_stage_1.py'],
    timestamp: '2026-12-12T10:00:10.000Z',
  });
  assert.equal(afterTests.state.current_state, STAGE_STATES.READY);

  // Order B: tests first, then commit
  const bTests = transition(s1, {
    type: 'TESTS_REGISTERED',
    spec_tests_sha256: 'tests1',
    clauses_count: 5,
    test_files: ['test_stage_1.py'],
    timestamp: '2026-12-12T10:00:05.000Z',
  });
  assert.equal(bTests.state.current_state, STAGE_STATES.COLLECTING);
  const bCommit = transition(bTests.state, {
    type: 'CANDIDATE_COMMITTED',
    commit_sha: 'cand1',
    timestamp: '2026-12-12T10:00:10.000Z',
  });
  assert.equal(bCommit.state.current_state, STAGE_STATES.READY);

  const binding = computeInputBinding({
    runId: 'r1',
    stage: 1,
    generation: 1,
    specSha256: 'spec1',
    candidateCommitSha: 'cand1',
    baseCommitSha: 'base0',
    cumulativeTestDigests: { 1: 'tests1' },
    verificationMode: 'internal',
  });
  const bDig = bindingDigest(binding);

  const verifying = transition(bCommit.state, {
    type: 'VERIFICATION_STARTED',
    attempt_id: 'att-1',
    pid: 1234,
    input_binding: binding,
    binding_digest: bDig,
    timestamp: '2026-12-12T10:00:15.000Z',
  }).state;
  assert.equal(verifying.current_state, STAGE_STATES.VERIFYING);

  const hb = transition(verifying, {
    type: 'VERIFICATION_HEARTBEAT',
    attempt_id: 'att-1',
    phase: 'suites',
    current_suite: 1,
    current_test: 'test_stage_1.py::test_a',
    elapsed_ms: 500,
    remaining_budget_ms: 9500,
    timestamp: '2026-12-12T10:00:16.000Z',
  }).state;
  assert.equal(hb.active_verification.current_test, 'test_stage_1.py::test_a');

  const verified = transition(hb, {
    type: 'VERIFICATION_COMPLETED',
    attempt_id: 'att-1',
    result_code: RESULT_CODES.PASS,
    current_binding_digest: bDig,
    duration_ms: 1200,
    network_isolated: true,
    timestamp: '2026-12-12T10:00:20.000Z',
  }).state;
  assert.equal(verified.current_state, STAGE_STATES.VERIFIED);
  assert.equal(isProofValidForBinding(verified, binding), true);
  assert.deepEqual(getAllowedActions(verified, 'verifier'), ['dfmcp_status', 'dfmcp_read_spec', 'dfmcp_seal']);

  // Changed input invalidates passing proof immediately.
  const invalidated = transition(verified, {
    type: 'CANDIDATE_COMMITTED',
    commit_sha: 'cand2',
    timestamp: '2026-12-12T10:00:21.000Z',
  });
  assert.equal(invalidated.invalidatedProof, true);
  assert.equal(invalidated.state.current_state, STAGE_STATES.READY);
  assert.equal(invalidated.state.valid_proof, null);
  assert.equal(invalidated.state.invalidated_proofs_count, 1);

  // Complete seal from verified state
  const sealing = transition(verified, {
    type: 'SEALING_STARTED',
    binding: bDig,
    timestamp: '2026-12-12T10:00:22.000Z',
  }).state;
  assert.equal(sealing.current_state, STAGE_STATES.SEALING);

  const sealed = transition(sealing, {
    type: 'STAGE_SEALED',
    main_commit_sha: 'main1',
    candidate_commit_sha: 'cand1',
    tag: 'stage-1-green',
    timestamp: '2026-12-12T10:00:23.000Z',
  }).state;
  assert.equal(sealed.current_state, STAGE_STATES.SEALED);
  assert.equal(sealed.sealed.tag, 'stage-1-green');

  assert.throws(
    () => transition(sealed, { type: 'CANDIDATE_COMMITTED', commit_sha: 'cand3' }),
    /SEALED/,
  );
});

test('pure stage-state-machine distinguishes TIMEOUT/INFRASTRUCTURE_ERROR from TEST_FAILURE and marks stale mid-run results', () => {
  const init = createInitialStageState({
    runId: 'r2',
    stage: 2,
    specSha256: 'spec2',
    baseCommitSha: 'base1',
    timestamp: '2026-12-12T10:00:00.000Z',
  });
  let st = transition(init, { type: 'CANDIDATE_COMMITTED', commit_sha: 'c1', timestamp: '2026-12-12T10:00:01.000Z' }).state;
  st = transition(st, { type: 'TESTS_REGISTERED', spec_tests_sha256: 't1', clauses_count: 3, timestamp: '2026-12-12T10:00:02.000Z' }).state;

  const binding1 = computeInputBinding({
    runId: 'r2',
    stage: 2,
    specSha256: 'spec2',
    candidateCommitSha: 'c1',
    baseCommitSha: 'base1',
    cumulativeTestDigests: { 1: 't0', 2: 't1' },
  });
  const bDig1 = bindingDigest(binding1);

  // Timeout enters RECOVERY with 0 failure_count.
  st = transition(st, { type: 'VERIFICATION_STARTED', attempt_id: 'a1', input_binding: binding1, binding_digest: bDig1, timestamp: '2026-12-12T10:00:03.000Z' }).state;
  st = transition(st, { type: 'VERIFICATION_COMPLETED', attempt_id: 'a1', result_code: RESULT_CODES.TIMEOUT, current_binding_digest: bDig1, duration_ms: 5000, timestamp: '2026-12-12T10:00:08.000Z' }).state;
  assert.equal(st.current_state, STAGE_STATES.RECOVERY);
  assert.equal(st.timeout_count, 1);
  assert.equal(st.recovery_count, 1);
  assert.equal(st.failure_count, 0);

  st = transition(st, { type: 'RECOVERY_RECONCILED', timestamp: '2026-12-12T10:00:09.000Z' }).state;
  assert.equal(st.current_state, STAGE_STATES.READY);
  assert.equal(st.successful_recovery_count, 1);

  // Mid-verification commit makes a raw PASS turn into STALE_RESULT and forbids sealing.
  st = transition(st, { type: 'VERIFICATION_STARTED', attempt_id: 'a2', input_binding: binding1, binding_digest: bDig1, timestamp: '2026-12-12T10:00:10.000Z' }).state;
  st = transition(st, { type: 'CANDIDATE_COMMITTED', commit_sha: 'c2', timestamp: '2026-12-12T10:00:11.000Z' }).state;
  assert.equal(st.current_state, STAGE_STATES.VERIFYING);
  assert.equal(st.active_verification.stale, true);

  st = transition(st, {
    type: 'VERIFICATION_COMPLETED',
    attempt_id: 'a2',
    result_code: RESULT_CODES.PASS,
    current_binding_digest: bDig1,
    duration_ms: 100,
    timestamp: '2026-12-12T10:00:12.000Z',
  }).state;
  assert.equal(st.current_state, STAGE_STATES.READY);
  assert.equal(st.valid_proof, null);
  assert.equal(st.verification_history.at(-1).result_code, RESULT_CODES.STALE_RESULT);
});
