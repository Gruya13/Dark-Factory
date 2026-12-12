import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectDashboardSnapshot, formatDashboard } from '../src/dashboard.mjs';
import { appendEvent, eventsLogPath, readEventLog, replayEventLog } from '../src/event-log.mjs';
import { runReplayCli } from '../src/event-replay.mjs';
import { diagnoseFailure, distillFailureLogs, sanitizeSecrets } from '../src/log-distiller.mjs';
import { collectRunMetrics } from '../src/metrics-collector.mjs';

test('scenarios 18 & 19: corrupted/duplicate event log handling and complete secret sanitization across logs and diagnostics', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ev-sec-'));
  const scratchDir = path.join(tmpDir, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });

  try {
    const fakeSecretA = 'sk-' + 'secret1234567890abcdef';
    const fakeSecretB = 'ghp_' + 'abcdefghijklmnopqrstuvwx1234';
    const fakeBearer = 'Bearer ' + 'tok9876543210abcdef1234';

    const ev1 = appendEvent(scratchDir, {
      run_id: 'sec-run',
      stage: 1,
      acting_role: 'coordinator',
      event_type: 'STAGE_PREPARED',
      new_state: 'PREPARED',
      artifact_ids: { spec_sha256: 'abc123', base_commit_sha: 'base0' },
      details: {
        spec_source: 'inline',
        spec_bytes: 100,
        spec_text: 'RAW SPEC SHOULD BE STRIPPED',
        api_key: fakeSecretA,
        note: `leaked ${fakeSecretA} and ${fakeBearer}`,
      },
      timestamp: '2026-12-12T10:00:00.000Z',
    });

    // Append duplicate event + corrupted line + truncated JSON line
    const logPath = eventsLogPath(scratchDir);
    fs.appendFileSync(logPath, JSON.stringify(ev1) + '\n');
    fs.appendFileSync(logPath, 'NOT_VALID_JSON\n');
    fs.appendFileSync(logPath, '{"seq": 99, "event_type": "TRUNCATED"');

    const logContent = fs.readFileSync(logPath, 'utf8');
    assert.ok(!logContent.includes(fakeSecretA), 'Secret A must never appear in events.jsonl');
    assert.ok(!logContent.includes(fakeBearer), 'Bearer token must never appear in events.jsonl');
    assert.ok(!logContent.includes('RAW SPEC SHOULD BE STRIPPED'), 'Raw spec must never appear in events.jsonl');

    const readRes = readEventLog(logPath);
    assert.equal(readRes.events.length, 1);
    assert.equal(readRes.duplicateEvents.length, 1);
    assert.equal(readRes.corruptedLines.length, 2);

    const strictReplay = replayEventLog({ eventsPath: logPath, strict: true });
    assert.equal(strictReplay.ok, false);
    assert.equal(strictReplay.corruptedLines.length, 2);

    const lenientReplay = replayEventLog({ eventsPath: logPath, strict: false });
    assert.equal(lenientReplay.ok, true);
    assert.equal(lenientReplay.stages['1'].current_state, 'PREPARED');

    // Secret sanitization & diagnosis classification
    const scrubbed = sanitizeSecrets(`Authorization: ${fakeBearer} / https://user:${fakeSecretB}@host/path API_KEY=topsecret123`);
    assert.ok(!scrubbed.includes(fakeSecretB));
    assert.ok(!scrubbed.includes('topsecret123'));

    const distilled = distillFailureLogs({
      text: `FAILED test_s1.py::test_auth\nAssertionError: got token ${fakeSecretA}\nE assert False`,
      maxLines: 25,
    });
    assert.ok(!distilled.includes(fakeSecretA));

    const diagTestAssumption = diagnoseFailure({
      failurePhase: 'suites',
      resultCode: 'TEST_FAILURE',
      text: 'FAILED test_stage_1.py::test_a\nAttributeError: \'Response\' object has no attribute \'status\'',
      suites: [{ stage: 1, passed: false, exitCode: 1 }],
      stage: 1,
    });
    assert.equal(diagTestAssumption.category, 'POTENTIAL_TEST_ASSUMPTION');
    assert.deepEqual(diagTestAssumption.failing_tests, ['test_stage_1.py::test_a']);

    const diagAppBug = diagnoseFailure({
      failurePhase: 'health',
      resultCode: 'HEALTH_FAILURE',
      error: `Service failed health check with key ${fakeSecretA}`,
      stage: 1,
    });
    assert.equal(diagAppBug.category, 'APPLICATION_ERROR');
    assert.ok(!diagAppBug.distilled_logs.includes(fakeSecretA));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extended metrics and read-only dashboard work deterministically from events + state files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-dash-test-'));
  const runRoot = path.join(tmpDir, 'run');
  const scratchDir = path.join(runRoot, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });

  try {
    appendEvent(scratchDir, {
      run_id: 'dash-1',
      stage: 1,
      acting_role: 'coordinator',
      event_type: 'STAGE_PREPARED',
      new_state: 'PREPARED',
      artifact_ids: { spec_sha256: 's1', base_commit_sha: 'b0' },
      timestamp: '2026-12-12T10:00:00.000Z',
    });
    appendEvent(scratchDir, {
      run_id: 'dash-1',
      stage: 1,
      acting_role: 'builder',
      event_type: 'CANDIDATE_COMMITTED',
      previous_state: 'PREPARED',
      new_state: 'COLLECTING',
      artifact_ids: { commit_sha: 'c1' },
      timestamp: '2026-12-12T10:00:10.000Z',
    });
    appendEvent(scratchDir, {
      run_id: 'dash-1',
      stage: 1,
      acting_role: 'spec-auditor',
      event_type: 'TESTS_REGISTERED',
      previous_state: 'COLLECTING',
      new_state: 'READY',
      artifact_ids: { spec_tests_sha256: 't1', cumulative_test_digests: { 1: 't1' } },
      details: { clauses_count: 4, test_files: ['test_stage_1.py'] },
      timestamp: '2026-12-12T10:00:25.000Z',
    });

    const replay = replayEventLog({ eventsPath: eventsLogPath(scratchDir), strict: true });
    assert.equal(replay.ok, true);
    fs.writeFileSync(path.join(scratchDir, 'stage-1-state.json'), JSON.stringify(replay.stages['1'], null, 2));

    const { metrics } = collectRunMetrics({ scratchDir, runId: 'dash-1' });
    assert.equal(metrics.stages['1'].builderWaitMs, 10_000);
    assert.equal(metrics.stages['1'].auditorWaitMs, 25_000);
    assert.equal(metrics.totalDurationMs, 25_000);
    assert.equal(metrics.confirmedEscalations, 0);

    const snap = collectDashboardSnapshot(runRoot, { nowMs: Date.parse('2026-12-12T10:01:00.000Z') });
    assert.equal(snap.stages.length, 1);
    assert.equal(snap.stages[0].current_state, 'READY');
    assert.equal(snap.stages[0].waiting_on, 'Verifier dfmcp_verify');
    const rendered = formatDashboard(snap);
    assert.match(rendered, /Stage 1 \[READY\]/);
    assert.match(rendered, /waiting: Verifier dfmcp_verify/);

    assert.equal(runReplayCli(['--run-root', runRoot, '--strict', '--compare-state']), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
