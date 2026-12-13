import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectRunMetrics } from '../src/metrics-collector.mjs';

test('collectRunMetrics aggregates stage states, auditor catches, 3-strike escalations, and llm-usage.jsonl', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-metrics-test-'));
  const scratchDir = path.join(tmpDir, 'scratch');
  fs.mkdirSync(path.join(scratchDir, 'logs'), { recursive: true });

  try {
    fs.writeFileSync(
      path.join(scratchDir, 'stage-1-state.json'),
      JSON.stringify({
        tests: { clausesCount: 6, specTestsSha256: 'abc123' },
        verifications: {
          'c1:abc123': { ok: false, failurePhase: 'suites' },
          'c2:abc123': { ok: false, failurePhase: 'suites' },
          'c3:abc123': { ok: false, failurePhase: 'suites' },
          'c4:abc123': { ok: true, failurePhase: null },
        },
        sealed: { mainCommitSha: 'deadbeef', tag: 'stage-1-green' },
      }),
    );

    const usageLines = [
      {
        timestamp: '2026-12-06T10:00:00.000Z',
        requestedModel: 'qwen2.5-14b',
        fallbackUsed: false,
        status: 200,
        latencyMs: 4000,
        inputTokens: 2000,
        cachedInputTokens: 500,
        outputTokens: 300,
      },
      {
        timestamp: '2026-12-06T10:02:00.000Z',
        requestedModel: 'qwen2.5-7b',
        fallbackUsed: true,
        status: 200,
        latencyMs: 6000,
        inputTokens: 1500,
        cachedInputTokens: 0,
        outputTokens: 200,
      },
    ];
    fs.writeFileSync(
      path.join(scratchDir, 'logs', 'llm-usage.jsonl'),
      usageLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    );

    const { metrics, outPath } = collectRunMetrics({ scratchDir, runId: 'run-test-1' });
    assert.ok(fs.existsSync(outPath));
    assert.equal(metrics.runId, 'run-test-1');
    assert.equal(metrics.stagesPassed, 1);
    assert.equal(metrics.totalAuditorCatches, 3);
    assert.equal(metrics.totalEscalations3Strike, 1);
    assert.equal(metrics.llm.totalRequests, 2);
    assert.equal(metrics.llm.fallbackCount, 1);
    assert.equal(metrics.llm.avgLatencyMs, 5000);
    assert.equal(metrics.llm.wallClockSec, 120);
    assert.equal(metrics.llm.byModel['qwen2.5-14b'].inputTokens, 2000);
    assert.equal(metrics.llm.byModel['qwen2.5-7b'].fallbackCount, 1);

    fs.writeFileSync(
      path.join(scratchDir, 'logs', 'room-messages.txt'),
      [
        '2026-12-11T20:20:46Z [task] df14-builder (Agent): context 21400/1048576 tokens',
        '2026-12-11T20:28:15Z [task] df14-builder (Agent): context 42150/1048576 tokens',
      ].join('\n') + '\n',
    );
    const { metrics: m2 } = collectRunMetrics({ scratchDir, runId: 'run-test-acp' });
    assert.equal(m2.acpContextUsage['df14-builder'].turns, 2);
    assert.equal(m2.acpContextUsage['df14-builder'].peakContextTokens, 42150);
    assert.equal(m2.acpContextUsage['df14-builder'].lastContextTokens, 42150);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('collectRunMetrics supports dark-factory-mcp snake_case schema and MEMORY.md sealed fallback', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-metrics-snake-'));
  const scratchDir = path.join(tmpDir, 'scratch');
  fs.mkdirSync(path.join(scratchDir, 'logs'), { recursive: true });

  try {
    fs.writeFileSync(
      path.join(scratchDir, 'stage-1-state.json'),
      JSON.stringify({
        stage: 1,
        clauses_count: 10,
        spec_tests_sha256: 'sha111',
        verifications: {
          'bad::sha111': { ok: false, failure_phase: 'suites', suites: [{ stage: 1, passed: false }] },
          'good::sha111': { ok: true, failure_phase: null, suites: [{ stage: 1, passed: true }] },
        },
        sealed: {
          main_commit_sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
          tag: 'stage-1-green',
        },
      }),
    );

    fs.writeFileSync(
      path.join(scratchDir, 'stage-2-state.json'),
      JSON.stringify({
        stage: 2,
        clauses_count: 16,
        spec_tests_sha256: 'sha222',
        verifications: {
          'good2::sha222': { ok: true, failure_phase: null, suites: [{ stage: 1, passed: true }, { stage: 2, passed: true }] },
        },
      }),
    );

    fs.writeFileSync(
      path.join(scratchDir, 'MEMORY.md'),
      '# Dark Factory Memory\n\n- Stage 2 sealed: main=ffff00001111 candidate=222233334444 tag=stage-2-green tests=sha222 (2026-12-11T20:30:00.000Z)\n',
    );

    const { metrics } = collectRunMetrics({ scratchDir, runId: 'snake-run' });
    assert.equal(metrics.stagesPassed, 2);
    assert.equal(metrics.totalAuditorCatches, 1);
    assert.equal(metrics.stages['1'].sealed, true);
    assert.equal(metrics.stages['1'].tag, 'stage-1-green');
    assert.equal(metrics.stages['1'].clausesCount, 10);
    assert.equal(metrics.stages['1'].specTestsSha256, 'sha111');
    assert.equal(metrics.stages['1'].auditorCatches, 1);
    assert.equal(metrics.stages['2'].sealed, true);
    assert.equal(metrics.stages['2'].tag, 'stage-2-green');
    assert.equal(metrics.stages['2'].clausesCount, 16);
    assert.equal(metrics.stages['2'].specTestsSha256, 'sha222');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('collectRunMetrics separates confirmed auditor catches from test-defect failures and ambiguous failures', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-metrics-attr-'));
  const scratchDir = path.join(tmpDir, 'scratch');
  fs.mkdirSync(path.join(scratchDir, 'logs'), { recursive: true });

  try {
    // Stage 1: genuine service bug caught (commit changed, same tests).
    fs.writeFileSync(
      path.join(scratchDir, 'stage-1-state.json'),
      JSON.stringify({
        stage: 1,
        verifications: {
          'c1a::t1': { ok: false, failure_phase: 'suites' },
          'c1b::t1': { ok: true, failure_phase: null },
        },
        sealed: { main_commit_sha: 'm1', tag: 'stage-1-green' },
      }),
    );

    // Stage 2: test defect fixed by Spec-Auditor (same commit, tests changed) — mirrors ledger Stage 2 / Ticket Drop Stage 1.
    fs.writeFileSync(
      path.join(scratchDir, 'stage-2-state.json'),
      JSON.stringify({
        stage: 2,
        verifications: {
          '3e6a6e0::d5d59692': { ok: false, failure_phase: 'suites' },
          '3e6a6e0::16b2d61e': { ok: true, failure_phase: null },
        },
        sealed: { main_commit_sha: 'm2', tag: 'stage-2-green' },
      }),
    );

    // Stage 4: both commit and tests changed before passing — mirrors ledger Stage 4.
    fs.writeFileSync(
      path.join(scratchDir, 'stage-4-state.json'),
      JSON.stringify({
        stage: 4,
        verifications: {
          'b6cfc6a::a8fc04c6': { ok: false, failure_phase: 'suites' },
          'eaa48b7::801924a5': { ok: true, failure_phase: null },
        },
        sealed: { main_commit_sha: 'm4', tag: 'stage-4-green' },
      }),
    );

    const { metrics } = collectRunMetrics({ scratchDir, runId: 'attr-run' });
    assert.equal(metrics.totalAuditorCatches, 1);
    assert.equal(metrics.totalTestDefectFailures, 1);
    assert.equal(metrics.totalAmbiguousSuiteFailures, 1);

    assert.equal(metrics.stages['1'].auditorCatches, 1);
    assert.equal(metrics.stages['1'].testDefectFailures, 0);
    assert.equal(metrics.stages['1'].ambiguousSuiteFailures, 0);

    assert.equal(metrics.stages['2'].auditorCatches, 0);
    assert.equal(metrics.stages['2'].testDefectFailures, 1);
    assert.equal(metrics.stages['2'].ambiguousSuiteFailures, 0);

    assert.equal(metrics.stages['4'].auditorCatches, 0);
    assert.equal(metrics.stages['4'].testDefectFailures, 0);
    assert.equal(metrics.stages['4'].ambiguousSuiteFailures, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
