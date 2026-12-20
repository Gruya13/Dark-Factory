import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  SCHEMA_VERSION,
  STAGE_STATES,
  bindingDigest,
  computeInputBinding,
  createInitialStageState,
  transition,
} from './stage-state-machine.mjs';
import { sanitizeSecrets } from './log-distiller.mjs';

export const EVENT_SCHEMA_VERSION = 1;

const FORBIDDEN_FIELDS = new Set([
  'content',
  'source_code',
  'test_code',
  'spec_text',
  'raw_spec',
  'raw_tests',
  'env',
  'secrets',
  'password',
  'token',
  'api_key',
  'auth',
  'authorization',
]);

function scrubValue(val, depth = 0) {
  if (depth > 8) return '[TRUNCATED]';
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return sanitizeSecrets(val);
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (Array.isArray(val)) return val.map((item) => scrubValue(item, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_FIELDS.has(k.toLowerCase())) continue;
      out[k] = scrubValue(v, depth + 1);
    }
    return out;
  }
  return String(val);
}

export function eventsLogPath(scratchDir) {
  return path.join(path.resolve(scratchDir), 'events.jsonl');
}

function withEventsLock(scratchDir, fn) {
  const absScratch = path.resolve(scratchDir);
  const lockPath = path.join(absScratch, 'events.lock');
  fs.mkdirSync(absScratch, { recursive: true });
  const deadline = Date.now() + 5000;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 30_000) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for events.lock');
      }
      Atomics.wait(sleepBuf, 0, 0, 10);
    }
  }

  try {
    return fn();
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

function nextSequenceNumber(logPath) {
  if (!fs.existsSync(logPath)) return 1;
  const content = fs.readFileSync(logPath, 'utf8');
  const lines = content.split('\n');
  let maxSeq = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (Number.isInteger(parsed?.seq) && parsed.seq > maxSeq) {
        maxSeq = parsed.seq;
        break;
      }
    } catch {
      // Skip corrupted trailing line and keep scanning backward.
    }
  }
  return maxSeq > 0 ? maxSeq + 1 : lines.filter((l) => l.trim()).length + 1;
}

/**
 * Append one sanitized structured event record to `<scratchDir>/events.jsonl` under lock.
 * Never logs secrets, source code, blind tests, or raw specifications.
 */
export function appendEvent(scratchDir, event) {
  const logPath = eventsLogPath(scratchDir);
  return withEventsLock(scratchDir, () => {
    const seq = Number.isInteger(event?.seq) ? event.seq : nextSequenceNumber(logPath);
    const record = {
      schema_version: EVENT_SCHEMA_VERSION,
      seq,
      event_id: event?.event_id || crypto.randomUUID(),
      timestamp: event?.timestamp || new Date().toISOString(),
      run_id: String(event?.run_id || ''),
      stage: Number.isInteger(event?.stage) ? event.stage : null,
      generation: Number.isInteger(event?.generation) ? event.generation : 1,
      revision: Number.isInteger(event?.revision) ? event.revision : null,
      acting_role: String(event?.acting_role || 'system'),
      event_type: String(event?.event_type || 'UNKNOWN'),
      previous_state: event?.previous_state ?? null,
      new_state: event?.new_state ?? null,
      result_code: event?.result_code ?? null,
      artifact_ids: scrubValue(event?.artifact_ids || {}),
      verification_attempt_id: event?.verification_attempt_id ?? null,
      duration_ms: event?.duration_ms !== undefined && event?.duration_ms !== null ? Number(event.duration_ms) : null,
      details: scrubValue(event?.details || {}),
    };
    const fd = fs.openSync(logPath, 'a');
    try {
      fs.writeSync(fd, JSON.stringify(record) + '\n', undefined, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return record;
  });
}

/**
 * Safely read `<scratchDir>/events.jsonl`, flagging corrupted/truncated lines and deduplicating duplicates.
 */
export function readEventLog(eventsPath) {
  const absPath = path.resolve(eventsPath);
  if (!fs.existsSync(absPath)) {
    return { exists: false, events: [], corruptedLines: [], duplicateEvents: [] };
  }
  const raw = fs.readFileSync(absPath, 'utf8');
  const rawLines = raw.split('\n');
  const events = [];
  const corruptedLines = [];
  const duplicateEvents = [];
  const seenIds = new Set();
  const seenKeys = new Set();

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNumber = idx + 1;
    const trimmed = rawLines[idx].trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      corruptedLines.push({
        lineNumber,
        reason: err.message,
        truncated: idx === rawLines.length - 1,
      });
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.event_type !== 'string') {
      corruptedLines.push({
        lineNumber,
        reason: 'Missing event_type or invalid event object',
        truncated: idx === rawLines.length - 1,
      });
      continue;
    }

    const dedupeKey = parsed.event_id
      ? `id:${parsed.event_id}`
      : `sig:${parsed.seq}:${parsed.stage}:${parsed.event_type}:${parsed.timestamp}`;
    if ((parsed.event_id && seenIds.has(parsed.event_id)) || seenKeys.has(dedupeKey)) {
      duplicateEvents.push({ lineNumber, event_id: parsed.event_id || null, event_type: parsed.event_type });
      continue;
    }
    if (parsed.event_id) seenIds.add(parsed.event_id);
    seenKeys.add(dedupeKey);
    events.push(parsed);
  }

  return { exists: true, events, corruptedLines, duplicateEvents };
}

function safeDiffMs(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, b - a);
}

/**
 * Deterministically replay `events.jsonl` through `stage-state-machine.mjs` without invoking
 * LLMs, BAND, Docker, or Git mutations. Reconstructs logical stage states and metrics.
 */
export function replayEventLog({ eventsPath, strict = false } = {}) {
  const { exists, events, corruptedLines, duplicateEvents } = readEventLog(eventsPath);
  const errors = [];
  if (strict && corruptedLines.length > 0) {
    errors.push(`Detected ${corruptedLines.length} corrupted line(s) in ${eventsPath}`);
  }

  const stages = {};
  let runId = '';
  let firstTs = null;
  let lastTs = null;
  const stageVerifyStarts = {};

  for (const ev of events) {
    if (ev.run_id && !runId) runId = ev.run_id;
    if (ev.timestamp) {
      if (!firstTs || ev.timestamp < firstTs) firstTs = ev.timestamp;
      if (!lastTs || ev.timestamp > lastTs) lastTs = ev.timestamp;
    }

    const stage = ev.stage;
    if (!Number.isInteger(stage) || stage < 1 || stage > 8) continue;
    const key = String(stage);

    try {
      if (ev.event_type === 'STAGE_PREPARED') {
        const a = ev.artifact_ids || {};
        stages[key] = createInitialStageState({
          runId: ev.run_id || runId,
          stage,
          generation: ev.generation || 1,
          specSha256: a.spec_sha256 || null,
          specSource: ev.details?.spec_source || null,
          specBytes: ev.details?.spec_bytes || 0,
          baseCommitSha: a.base_commit_sha || null,
          candidateBranch: a.candidate_branch || `builder/stage-${stage}`,
          timestamp: ev.timestamp,
        });
        continue;
      }

      if (!stages[key]) {
        stages[key] = createInitialStageState({
          runId: ev.run_id || runId,
          stage,
          generation: ev.generation || 1,
          timestamp: ev.timestamp,
        });
      }

      const cur = stages[key];
      const a = ev.artifact_ids || {};
      const d = ev.details || {};

      switch (ev.event_type) {
        case 'STAGE_RESUMED':
        case 'SPEC_CONFLICT':
        case 'PROOF_INVALIDATED':
        case 'STAGE_SEALED_IDEMPOTENT':
          // Informational / audit events; no mutation beyond optional invalidation already tracked in input events.
          break;

        case 'CANDIDATE_COMMITTED': {
          stages[key] = transition(cur, {
            type: 'CANDIDATE_COMMITTED',
            commit_sha: a.commit_sha || a.candidate_commit_sha,
            base_commit_sha: a.base_commit_sha,
            timestamp: ev.timestamp,
          }).state;
          break;
        }

        case 'TESTS_REGISTERED': {
          stages[key] = transition(cur, {
            type: 'TESTS_REGISTERED',
            spec_tests_sha256: a.spec_tests_sha256,
            clauses_count: d.clauses_count ?? cur.clauses_count,
            test_files: d.test_files ?? cur.test_files,
            test_snapshot_dir: d.test_snapshot_dir,
            cumulative_test_digests: a.cumulative_test_digests,
            timestamp: ev.timestamp,
          }).state;
          break;
        }

        case 'VERIFICATION_STARTED': {
          const inputBinding = d.input_binding || computeInputBinding({
            runId: ev.run_id || cur.run_id,
            stage,
            generation: cur.generation,
            specSha256: cur.spec_sha256,
            candidateCommitSha: a.commit_sha || cur.candidate_commit_sha,
            baseCommitSha: cur.base_commit_sha,
            cumulativeTestDigests: a.cumulative_test_digests || cur.cumulative_test_digests,
            verificationMode: d.verification_mode || 'internal',
            challengeTrack: d.challenge_track || null,
            harnessIdentity: d.harness_identity || null,
            harnessVersion: d.harness_version || null,
          });
          const bDigest = a.binding_digest || bindingDigest(inputBinding);
          stages[key] = transition(cur, {
            type: 'VERIFICATION_STARTED',
            attempt_id: ev.verification_attempt_id,
            pid: d.pid ?? null,
            phase: d.phase || 'initializing',
            remaining_budget_ms: d.remaining_budget_ms ?? null,
            budgets: d.budgets ?? null,
            input_binding: inputBinding,
            binding_digest: bDigest,
            docker_resources: d.docker_resources || {},
            timestamp: ev.timestamp,
          }).state;
          stageVerifyStarts[key] = ev.verification_attempt_id;
          break;
        }

        case 'VERIFICATION_HEARTBEAT': {
          stages[key] = transition(cur, {
            type: 'VERIFICATION_HEARTBEAT',
            attempt_id: ev.verification_attempt_id,
            phase: d.phase,
            current_suite: d.current_suite,
            current_test: d.current_test,
            elapsed_ms: ev.duration_ms,
            remaining_budget_ms: d.remaining_budget_ms,
            docker_resources: d.docker_resources,
            progressed: d.progressed,
            timestamp: ev.timestamp,
          }).state;
          break;
        }

        case 'VERIFICATION_COMPLETED': {
          const currentBindingDigest = d.current_binding_digest || cur.active_verification?.binding_digest;
          const replayedDiagnosis = d.diagnosis ?? (
            d.diagnosis_category || Array.isArray(d.diagnosis_failing_tests)
              ? {
                category: d.diagnosis_category || null,
                failing_tests: Array.isArray(d.diagnosis_failing_tests) ? d.diagnosis_failing_tests : [],
              }
              : null
          );
          stages[key] = transition(cur, {
            type: 'VERIFICATION_COMPLETED',
            attempt_id: ev.verification_attempt_id,
            result_code: d.raw_result_code || ev.result_code,
            current_binding_digest: currentBindingDigest,
            duration_ms: ev.duration_ms ?? 0,
            failure_phase: d.failure_phase ?? null,
            network_isolated: d.network_isolated ?? false,
            health_ready_ms: d.health_ready_ms ?? null,
            suites: d.suites ?? [],
            official_harness: d.official_harness ?? null,
            distilled_logs: d.distilled_logs ?? '',
            error: d.error ?? '',
            diagnosis: replayedDiagnosis,
            timestamp: ev.timestamp,
          }).state;
          break;
        }

        case 'RECOVERY_RECONCILED': {
          stages[key] = transition(cur, {
            type: 'RECOVERY_RECONCILED',
            result_code: ev.result_code,
            duration_ms: ev.duration_ms ?? 0,
            reason: d.reason || d.error || null,
            timestamp: ev.timestamp,
          }).state;
          break;
        }

        case 'SEALING_STARTED': {
          const inputBinding = cur.valid_proof?.input_binding || computeInputBinding({
            runId: ev.run_id || cur.run_id,
            stage,
            generation: cur.generation,
            specSha256: cur.spec_sha256,
            candidateCommitSha: a.candidate_commit_sha || a.commit_sha || cur.candidate_commit_sha,
            baseCommitSha: cur.base_commit_sha,
            cumulativeTestDigests: cur.cumulative_test_digests,
            verificationMode: cur.valid_proof?.verification_mode || d.verification_mode || 'internal',
            challengeTrack: cur.valid_proof?.challenge_track ?? d.challenge_track ?? null,
            harnessIdentity: cur.valid_proof?.harness_identity ?? d.harness_identity ?? null,
            harnessVersion: cur.valid_proof?.harness_version ?? d.harness_version ?? null,
          });
          stages[key] = transition(cur, {
            type: 'SEALING_STARTED',
            binding: a.binding_digest || bindingDigest(inputBinding),
            timestamp: ev.timestamp,
          }).state;
          break;
        }

        case 'SEALING_FAILED': {
          stages[key] = transition(cur, {
            type: 'SEALING_FAILED',
            code: ev.result_code || d.code || 'SEAL_FAILED',
            error: d.error || 'Sealing failed',
            timestamp: ev.timestamp,
          }).state;
          break;
        }

        case 'STAGE_SEALED': {
          stages[key] = transition(cur, {
            type: 'STAGE_SEALED',
            main_commit_sha: a.main_commit_sha,
            candidate_commit_sha: a.candidate_commit_sha || cur.candidate_commit_sha,
            tag: a.tag || `stage-${stage}-green`,
            spec_tests_sha256: a.spec_tests_sha256 || cur.spec_tests_sha256,
            cumulative_test_digests: a.cumulative_test_digests || cur.cumulative_test_digests,
            timestamp: ev.timestamp,
          }).state;
          break;
        }

        case 'ESCALATION_RECORDED': {
          stages[key] = transition(cur, {
            type: 'ESCALATION_RECORDED',
            timestamp: ev.timestamp,
          }).state;
          break;
        }

        case 'OPTIMIZATION_REQUESTED':
        case 'OPTIMIZATION_VERIFIED':
        case 'OPTIMIZATION_NEEDS_FIX': {
          stages[key] = {
            ...cur,
            timestamps: { ...(cur.timestamps || {}), updated_at: ev.timestamp },
          };
          break;
        }

        case 'OPTIMIZATION_SKIPPED':
        case 'OPTIMIZATION_ROLLED_BACK': {
          const restoredCommit = a.baseline_commit_sha || cur.candidate_commit_sha;
          stages[key] = {
            ...cur,
            current_state: ev.new_state || 'VERIFIED',
            candidate_commit_sha: restoredCommit,
            timestamps: { ...(cur.timestamps || {}), updated_at: ev.timestamp },
          };
          break;
        }

        default:
          errors.push(`Unknown event_type ${ev.event_type} at seq ${ev.seq}`);
      }
    } catch (err) {
      errors.push(`Replay error at seq ${ev.seq} (${ev.event_type}, stage=${stage}): ${err.message}`);
    }
  }

  const stageMetrics = {};
  let sealedStages = 0;
  let actualVerificationAttempts = 0;
  let confirmedFailures = 0;
  let infrastructureErrors = 0;
  let timeouts = 0;
  let successfulRecoveries = 0;
  let invalidatedProofs = 0;
  let testRevisions = 0;
  let confirmedEscalations = 0;
  let totalVerificationDurationMs = 0;

  for (const [key, st] of Object.entries(stages)) {
    const sealed = st.current_state === STAGE_STATES.SEALED;
    if (sealed) sealedStages += 1;

    const preparedAt = st.timestamps?.prepared_at || null;
    const endIso = st.timestamps?.sealed_at || st.timestamps?.updated_at || null;
    const stageDurationMs = safeDiffMs(preparedAt, endIso) ?? 0;
    const builderWaitMs = safeDiffMs(preparedAt, st.timestamps?.candidate_updated_at) ?? 0;
    const auditorWaitMs = safeDiffMs(preparedAt, st.timestamps?.tests_updated_at) ?? 0;
    const verificationDurationMs = (st.verification_history || []).reduce(
      (sum, h) => sum + Number(h.duration_ms || 0),
      0,
    );
    const attempts = (st.verification_history || []).length;

    actualVerificationAttempts += attempts;
    confirmedFailures += Number(st.failure_count || 0);
    infrastructureErrors += Number(st.infrastructure_error_count || 0);
    timeouts += Number(st.timeout_count || 0);
    successfulRecoveries += Number(st.successful_recovery_count || 0);
    invalidatedProofs += Number(st.invalidated_proofs_count || 0);
    testRevisions += Number(st.test_revisions || 0);
    confirmedEscalations += Number(st.confirmed_escalation_count || 0);
    totalVerificationDurationMs += verificationDurationMs;

    stageMetrics[key] = {
      schemaVersion: SCHEMA_VERSION,
      currentState: st.current_state,
      sealed,
      tag: st.sealed?.tag ?? null,
      clausesCount: st.clauses_count || 0,
      specSha256: st.spec_sha256 || null,
      specTestsSha256: st.spec_tests_sha256 || null,
      candidateCommitSha: st.candidate_commit_sha || null,
      durationMs: stageDurationMs,
      builderWaitMs,
      auditorWaitMs,
      verificationDurationMs,
      actualVerificationAttempts: attempts,
      confirmedFailures: st.failure_count || 0,
      infrastructureErrors: st.infrastructure_error_count || 0,
      timeouts: st.timeout_count || 0,
      successfulRecoveries: st.successful_recovery_count || 0,
      invalidatedProofs: st.invalidated_proofs_count || 0,
      testRevisions: st.test_revisions || 0,
      confirmedEscalations: st.confirmed_escalation_count || 0,
    };
  }

  return {
    ok: errors.length === 0 && (!strict || corruptedLines.length === 0),
    exists,
    runId,
    eventsProcessed: events.length,
    corruptedLines,
    duplicateEvents,
    errors,
    stages,
    metrics: {
      runId,
      totalDurationMs: safeDiffMs(firstTs, lastTs) ?? 0,
      sealedStages,
      actualVerificationAttempts,
      confirmedFailures,
      infrastructureErrors,
      timeouts,
      successfulRecoveries,
      invalidatedProofs,
      testRevisions,
      confirmedEscalations,
      verificationDurationMs: totalVerificationDurationMs,
      stages: stageMetrics,
    },
  };
}
