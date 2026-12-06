import test from 'node:test';
import assert from 'node:assert/strict';

import { distillFailureLogs, stripAnsi } from '../src/log-distiller.mjs';

function countNonEmptyLines(text) {
  if (!text) return 0;
  return text.split('\n').filter((line) => line.trim().length > 0).length;
}

test('stripAnsi removes ANSI color and control sequences', () => {
  const input = '\x1B[31mFAILED\x1B[0m tests/test_api.py::test_health \x1B[1;33mAssertionError\x1B[0m\r\n';
  assert.equal(stripAnsi(input), 'FAILED tests/test_api.py::test_health AssertionError\n');
});

test('distillFailureLogs caps output strictly at <= maxLines and prioritizes pytest errors and traceback tails', () => {
  const noise = Array.from({ length: 120 }, (_, i) => `INFO setup step ${i}: loading fixtures and warming cache`);
  const deepFrames = Array.from(
    { length: 20 },
    (_, i) => `  File "/app/framework/layer_${i}.py", line ${100 + i}, in dispatch\n    return next_handler(req)`,
  );
  const pytestOutput = [
    ...noise,
    '\x1B[31m___________________ test_create_order ___________________\x1B[0m',
    'Traceback (most recent call last):',
    ...deepFrames,
    '  File "/app/service/orders.py", line 42, in create_order',
    '    raise ValueError("missing tenant_id")',
    '\x1B[31mE       AssertionError: assert 500 == 201\x1B[0m',
    '\x1B[31mE        +  where 500 = <Response [500 Internal Server Error]>.status_code\x1B[0m',
    'FAILED test_orders.py::test_create_order - AssertionError: assert 500 == 201',
    '========================= 1 failed, 14 passed in 2.34s =========================',
  ].join('\n');

  const distilled = distillFailureLogs({ text: pytestOutput, maxLines: 25 });
  assert.ok(!distilled.includes('\x1B['), 'ANSI escape codes must be stripped');
  assert.ok(countNonEmptyLines(distilled) <= 25, `Expected <=25 lines, got ${countNonEmptyLines(distilled)}`);
  assert.match(distilled, /FAILED test_orders\.py::test_create_order/);
  assert.match(distilled, /AssertionError: assert 500 == 201/);
  assert.match(distilled, /E\s+AssertionError/);
  assert.match(distilled, /orders\.py", line 42/);

  const strictCap = distillFailureLogs({ text: pytestOutput, maxLines: 6 });
  assert.ok(countNonEmptyLines(strictCap) <= 6, `Expected <=6 lines, got ${countNonEmptyLines(strictCap)}`);
  assert.match(strictCap, /FAILED test_orders\.py::test_create_order/);

  const singleLine = distillFailureLogs({ text: pytestOutput, maxLines: 1 });
  assert.equal(countNonEmptyLines(singleLine), 1);
  assert.match(singleLine, /(?:FAILED test_orders\.py::test_create_order|1 failed)/);
});

test('distillFailureLogs prioritizes Docker build errors and HTTP errors with container logs', () => {
  const dockerNoise = Array.from({ length: 60 }, (_, i) => `#${i + 1} [builder ${i}/60] RUN echo step ${i}`);
  const dockerFailure = [
    ...dockerNoise,
    '#61 [builder 60/60] RUN pip install -r requirements.txt',
    '#61 ERROR: process "/bin/sh -c pip install -r requirements.txt" did not complete successfully: exit code: 1',
    'ERROR: failed to solve: executor failed running [/bin/sh -c pip install -r requirements.txt]: exit code: 1',
  ].join('\n');

  const distilledBuild = distillFailureLogs({ text: dockerFailure, maxLines: 10 });
  assert.ok(countNonEmptyLines(distilledBuild) <= 10);
  assert.match(distilledBuild, /failed to solve/);
  assert.match(distilledBuild, /exit code: 1/);

  const containerLogs = [
    '--- container logs (df-svc-abc123) ---',
    'INFO:     Started server process [1]',
    'INFO:     "GET /health HTTP/1.1" 200 OK',
    'ERROR:    "POST /orders HTTP/1.1" 500 Internal Server Error',
    'RuntimeError: database connection pool exhausted',
  ].join('\n');

  const testLogs = [
    'FAILED test_stage1.py::test_orders - assert 500 == 200',
    'E       assert 500 == 200',
  ].join('\n');

  const combined = distillFailureLogs({ text: testLogs, containerLogs, maxLines: 8 });
  assert.ok(countNonEmptyLines(combined) <= 8);
  assert.match(combined, /FAILED test_stage1\.py::test_orders/);
  assert.match(combined, /500 Internal Server Error/);
  assert.match(combined, /RuntimeError: database connection pool exhausted/);
});

test('distillFailureLogs handles empty inputs, maxLines=0, and plain-text fallback', () => {
  assert.equal(distillFailureLogs({ text: '', containerLogs: '' }), '');
  assert.equal(distillFailureLogs({ text: 'some error', maxLines: 0 }), '');

  const plain = Array.from({ length: 40 }, (_, i) => `plain output line ${i + 1}`).join('\n');
  const distilled = distillFailureLogs({ text: plain, maxLines: 5 });
  assert.equal(countNonEmptyLines(distilled), 5);
  assert.match(distilled, /plain output line 40/);
});
