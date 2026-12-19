import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const LAUNCH_SCRIPT = path.join(REPO_ROOT, 'scripts/launch-factory-run.sh');
const RECORD_SCRIPT = path.join(REPO_ROOT, 'scripts/record-run.sh');

test('launch-factory-run.sh --dry-run creates clean result repo, synced mandates, and isolated codex config', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-launch-test-'));
  const runId = `test-dry-${Date.now()}`;
  const runRoot = path.join(REPO_ROOT, 'runs', runId);
  const codexHome = path.join(tmpDir, 'codex-home');

  try {
    const out = execFileSync(
      LAUNCH_SCRIPT,
      [
        '--run-id', runId,
        '--track', 'toy',
        '--codex-home', codexHome,
        '--model-a', 'qwen2.5-14b',
        '--model-b', 'qwen2.5-7b',
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    assert.match(out, /DRY_RUN_OK/);
    assert.ok(fs.existsSync(path.join(runRoot, 'result', 'README.md')));
    assert.ok(fs.existsSync(path.join(runRoot, 'result', 'FACTORY.md')));
    assert.ok(fs.existsSync(path.join(runRoot, 'result', 'mandates', 'df-coordinator.md')));
    assert.ok(fs.existsSync(path.join(runRoot, 'result', 'mandates', 'df-verifier.md')));

    const coordMandate = fs.readFileSync(path.join(runRoot, 'result', 'mandates', 'df-coordinator.md'), 'utf8');
    const verMandate = fs.readFileSync(path.join(runRoot, 'result', 'mandates', 'df-verifier.md'), 'utf8');
    assert.match(coordMandate, /^Model: qwen2\.5-14b$/m);
    assert.match(verMandate, /^Model: qwen2\.5-7b$/m);

    const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    assert.match(cfg, /"--run-root"/);
    assert.match(cfg, /"--track", "toy"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test('record-run.sh logs valid JSONL system metrics under systemd-inhibit (--no-video short soak)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-record-test-'));
  const metricsLog = path.join(tmpDir, 'soak.jsonl');
  try {
    execFileSync(
      RECORD_SCRIPT,
      ['--metrics-log', metricsLog, '--duration', '1', '--interval', '1', '--no-video'],
      { encoding: 'utf8' },
    );
    const lines = fs.readFileSync(metricsLog, 'utf8').trim().split('\n');
    assert.ok(lines.length >= 1);
    const rec = JSON.parse(lines[0]);
    assert.equal(typeof rec.memUsedMb, 'number');
    assert.equal(typeof rec.memAvailMb, 'number');
    assert.equal(typeof rec.diskFreeMb, 'number');
    assert.equal(typeof rec.dockerRunning, 'number');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
