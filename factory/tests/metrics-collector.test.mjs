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
