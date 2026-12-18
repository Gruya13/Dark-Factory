import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateRun,
  homeLooksFresh,
  parseAcpQuota,
  readSeatHomesEnv,
} from '../../scripts/lib/quota.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const PREFLIGHT = path.join(REPO_ROOT, 'scripts', 'quota-preflight.mjs');
const WATCH = path.join(REPO_ROOT, 'scripts', 'watch-run.mjs');
const LAUNCH = path.join(REPO_ROOT, 'scripts', 'launch-factory-run.sh');

function makeRunRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-run11-test-'));
  fs.mkdirSync(path.join(root, 'scratch', 'logs'), { recursive: true });
  return root;
}

function writeAcpLog(dir, lines) {
  const logDir = path.join(dir, 'antigravity-cli', 'log');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'acp-server-20261216_024927-1.log'), `${lines.join('\n')}\n`);
}

function makeUpstreams(root) {
  const file = path.join(root, 'upstreams.json');
  fs.writeFileSync(file, JSON.stringify({
    models: {
      'deepseek-flash': { primary: { model: 'deepseek-flash', maxTokens: 32768, maxContextTokens: 48000 } },
      'deepseek-flash-verifier': { primary: { model: 'deepseek-flash', maxTokens: 32768, maxContextTokens: 48000 } },
    },
  }, null, 2));
  return file;
}

test('quota parser distinguishes active and expired Antigravity quota walls', () => {
  const line = 'E1216 03:07:05.991472 6977 errorreport.go:287] agent executor error: '
    + 'transport error (ResourceExhausted, HTTP 429): Individual quota reached. '
    + 'Resets in 65h18m10s.: RESOURCE_EXHAUSTED (code 429)';
  const active = parseAcpQuota(line, new Date('2026-12-16T03:10:00+01:00'));
  assert.equal(active.active, true);
  assert.ok(active.resetAt);
  const expired = parseAcpQuota(line, new Date('2026-12-19T12:00:00+01:00'));
  assert.equal(expired.active, false);
  assert.equal(parseAcpQuota('I1216 03:07:05.000000 no quota here', new Date()), null);
});

test('quota preflight fails on an active quota and passes after its reset', () => {
  const root = makeRunRoot();
  const agy = path.join(root, 'agy');
  try {
    fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
    writeAcpLog(agy, [
      'E1216 03:07:05.991472 6977 errorreport.go:287] transport error (ResourceExhausted, HTTP 429): '
      + 'Individual quota reached. Resets in 65h18m10s.',
    ]);
    const upstreams = makeUpstreams(root);
    const baseArgs = [
      PREFLIGHT, '--run-root', root, '--agy-gemini-dir', agy, '--upstreams', upstreams,
      '--skip-proxy', '--model-a', 'deepseek-flash', '--model-b', 'deepseek-flash-verifier',
    ];
    let activeOut = '';
    let activeStatus = 0;
    try {
      activeOut = execFileSync(process.execPath, [...baseArgs, '--now', '2026-12-16T03:10:00+01:00'],
        { encoding: 'utf8' });
    } catch (error) {
      activeStatus = error.status;
      activeOut = `${error.stdout || ''}${error.stderr || ''}`;
    }
    assert.equal(activeStatus, 1);
    assert.match(activeOut, /QUOTA_PREFLIGHT_FAILED/);
    assert.ok(fs.existsSync(path.join(root, 'scratch', 'quota-preflight.json')));
    const report = JSON.parse(fs.readFileSync(path.join(root, 'scratch', 'quota-preflight.json'), 'utf8'));
    assert.equal(report.ok, false);
    assert.ok(report.checks.some((c) => c.name === 'quota' && c.status === 'fail'));

    const expired = execFileSync(process.execPath, [...baseArgs, '--now', '2026-12-19T12:00:00+01:00'],
      { encoding: 'utf8' });
    assert.match(expired, /QUOTA_PREFLIGHT_OK/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watch-run emits one quota event and does not duplicate it on the next pass', () => {
  const root = makeRunRoot();
  const agy = path.join(root, 'agy');
  try {
    fs.writeFileSync(path.join(root, 'scratch', 'events.jsonl'),
      `${JSON.stringify({ timestamp: '2026-12-16T01:00:00Z', event_type: 'STAGE_PREPARED', new_state: 'PREPARED' })}\n`);
    fs.writeFileSync(path.join(root, 'scratch', 'logs', 'llm-usage.jsonl'),
      `${JSON.stringify({ timestamp: '2026-12-16T01:01:00Z', requestedModel: 'deepseek-flash', status: 200 })}\n`);
    writeAcpLog(agy, [
      'E1216 03:07:05.991472 6977 errorreport.go:287] transport error (ResourceExhausted, HTTP 429): '
      + 'Individual quota reached. Resets in 999h0m0s.',
    ]);
    for (let i = 0; i < 2; i += 1) {
      execFileSync(process.execPath, [WATCH, '--run-root', root, '--agy-gemini-dir', agy,
        '--no-notify', '--once'], { encoding: 'utf8' });
    }
    const events = fs.readFileSync(path.join(root, 'scratch', 'watch-events.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.filter((e) => e.type === 'quota').length, 1);
    const state = JSON.parse(fs.readFileSync(path.join(root, 'scratch', 'watch-state.json'), 'utf8'));
    assert.equal(state.lastEvaluation.quotaActive, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watch-run detects a quiet room without a quota wall as a stall', () => {
  const root = makeRunRoot();
  const agy = path.join(root, 'agy');
  try {
    fs.writeFileSync(path.join(root, 'scratch', 'events.jsonl'),
      `${JSON.stringify({ timestamp: '2020-01-01T00:00:00Z', event_type: 'STAGE_PREPARED', new_state: 'PREPARED' })}\n`);
    fs.writeFileSync(path.join(root, 'scratch', 'logs', 'llm-usage.jsonl'),
      `${JSON.stringify({ timestamp: '2020-01-01T00:01:00Z', requestedModel: 'deepseek-flash', status: 200 })}\n`);
    execFileSync(process.execPath, [WATCH, '--run-root', root, '--agy-gemini-dir', agy,
      '--no-notify', '--once', '--idle-min', '1'], { encoding: 'utf8' });
    const events = fs.readFileSync(path.join(root, 'scratch', 'watch-events.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.filter((e) => e.type === 'stall').length, 1);
    const result = evaluateRun({ runRoot: root, agyGeminiDir: agy, idleMinutes: 1 });
    assert.equal(result.stall, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('seat homes are run-scoped via seat-homes.env and fresh homes reject old memory', () => {
  const root = makeRunRoot();
  const run = path.join(root, 'run');
  const cwd = path.join(run, 'scratch', 'seats', 'coordinator');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(run, 'scratch', 'seat-homes.env'),
    'DF_CODEX_HOME=/tmp/fresh-codex\nDF_CHATGPT_CODEX_HOME=/tmp/fresh-chatgpt\nDF_AGY_GEMINI_DIR=/tmp/fresh-agy\n');
  const out = execFileSync('bash', ['-c',
    'source "$1/scripts/lib/seat-homes.sh"; cd "$2"; df_load_seat_homes; printf "%s\\n" "$DF_CODEX_HOME"',
    '_', REPO_ROOT, cwd], { encoding: 'utf8' });
  assert.equal(out.trim(), '/tmp/fresh-codex');
  assert.equal(readSeatHomesEnv(run).DF_AGY_GEMINI_DIR, '/tmp/fresh-agy');

  const oldHome = path.join(root, 'old-codex');
  fs.mkdirSync(path.join(oldHome, 'sessions'), { recursive: true });
  assert.equal(homeLooksFresh(oldHome), false);
  const freshHome = path.join(root, 'fresh-codex');
  fs.mkdirSync(freshHome, { recursive: true });
  assert.equal(homeLooksFresh(freshHome), true);
});

test('launch --fresh-seat-homes writes run-scoped homes into seat-homes.env', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-fresh-homes-'));
  const runId = `test-fresh-${Date.now()}`;
  const runRoot = path.join(REPO_ROOT, 'runs', runId);
  try {
    const out = execFileSync(LAUNCH, [
      '--run-id', runId, '--track', 'toy', '--preset', 'proxy-only',
      '--fresh-seat-homes', '--seat-home-root', root, '--dry-run',
    ], { encoding: 'utf8' });
    assert.match(out, /DRY_RUN_OK/);
    const env = fs.readFileSync(path.join(runRoot, 'scratch', 'seat-homes.env'), 'utf8');
    assert.match(env, new RegExp(`DF_CODEX_HOME=${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.codex-df-${runId}`));
    assert.match(env, new RegExp(`DF_CHATGPT_CODEX_HOME=${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.codex-df-chatgpt-${runId}`));
    assert.match(env, new RegExp(`DF_AGY_GEMINI_DIR=${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.gemini-df-builder-${runId}`));
    const agyWrapper = fs.readFileSync(
      path.join(runRoot, 'scratch', 'seat-wrappers', 'agy-builder.sh'), 'utf8');
    assert.match(agyWrapper, new RegExp(`export DF_AGY_GEMINI_DIR=.*\\.gemini-df-builder-${runId}`));
    assert.match(agyWrapper, /exec .*scripts\/agy-df-builder\.sh/);
    const codexWrapper = fs.readFileSync(
      path.join(runRoot, 'scratch', 'seat-wrappers', 'codex-proxy.sh'), 'utf8');
    assert.match(codexWrapper, new RegExp(`export DF_CODEX_HOME=.*\\.codex-df-${runId}`));
    // Simulate BAND's ACP spawn: cwd outside the run, explicit env still fresh.
    const fakeAgy = path.join(root, 'fake-agy');
    fs.writeFileSync(fakeAgy, '#!/usr/bin/env bash\nprintf "%s\\n" "$DF_AGY_GEMINI_DIR"\n');
    fs.chmodSync(fakeAgy, 0o755);
    const got = execFileSync(
      path.join(runRoot, 'scratch', 'seat-wrappers', 'agy-builder.sh'), [],
      { encoding: 'utf8', cwd: os.tmpdir(), env: { ...process.env, DF_AGY_BIN: fakeAgy } });
    assert.equal(got.trim(), path.join(root, `.gemini-df-builder-${runId}`));
  } finally {
    fs.rmSync(runRoot, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
