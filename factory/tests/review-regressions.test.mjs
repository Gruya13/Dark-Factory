import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  handleToolCall,
  parseConfig,
} from '../src/dark-factory-mcp.mjs';
import { runIsolatedServiceGate } from '../src/docker-offline-gate.mjs';
import { replayEventLog } from '../src/event-log.mjs';
import { diagnoseFailure } from '../src/log-distiller.mjs';
import { initRunDirectories } from '../src/stage-workspace.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_PATH = path.resolve(__dirname, '../src/dark-factory-mcp.mjs');
const LAUNCH_SCRIPT = path.join(REPO_ROOT, 'scripts/launch-factory-run.sh');
const JUDGE_SCRIPT = path.join(REPO_ROOT, 'scripts/judge-verify.sh');
const CODEX_SEAT_WRAPPER = path.join(REPO_ROOT, 'scripts/codex-df-seat.sh');
const CHATGPT_SEAT_WRAPPER = path.join(REPO_ROOT, 'scripts/codex-df-chatgpt-seat.sh');
const HARNESS_ROOT = path.join(REPO_ROOT, 'arena/tlv-buildathon-2026');

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeWritable(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.chmodSync(targetPath, 0o755);
    for (const entry of fs.readdirSync(targetPath)) {
      makeWritable(path.join(targetPath, entry));
    }
  } else if (stat.isFile()) {
    fs.chmodSync(targetPath, 0o644);
  }
}

function makeTempRun(prefix = 'df-rev-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const runRoot = path.join(tmpDir, 'run');
  return { tmpDir, runRoot };
}

function callJson(toolName, args, config) {
  return handleToolCall({ name: toolName, arguments: args }, config)
    .then((res) => JSON.parse(res.content[0].text));
}

function validServerPy() {
  return [
    'import json, os',
    'from http.server import BaseHTTPRequestHandler, HTTPServer',
    'PORT = int(os.environ.get("PORT", "8080"))',
    'class H(BaseHTTPRequestHandler):',
    '    def do_GET(self):',
    '        if self.path == "/health":',
    '            self.send_response(200)',
    '            self.send_header("Content-Type", "application/json")',
    '            self.end_headers()',
    '            self.wfile.write(b\'{"status":"ok"}\')',
    '        else:',
    '            self.send_response(404)',
    '            self.end_headers()',
    '    def do_POST(self):',
    '        self.send_response(200)',
    '        self.end_headers()',
    '        self.wfile.write(b"{}")',
    'if __name__ == "__main__":',
    '    HTTPServer(("0.0.0.0", PORT), H).serve_forever()',
    '',
  ].join('\n');
}

function validTestPy() {
  return [
    'import os, httpx',
    'BASE_URL = os.environ["BASE_URL"]',
    'def test_health():',
    '    r = httpx.get(f"{BASE_URL}/health", timeout=2.0)',
    '    assert r.status_code == 200',
    '    assert r.json()["status"] == "ok"',
    'def test_post():',
    '    r = httpx.post(f"{BASE_URL}/x", timeout=2.0)',
    '    assert r.status_code == 200',
    '',
  ].join('\n');
}

function okGateRunner(stage = 1) {
  return async () => ({
    ok: true,
    resultCode: 'PASS',
    stage,
    networkIsolated: true,
    healthReadyMs: 100,
    suites: Array.from({ length: stage }, (_, idx) => ({
      stage: idx + 1,
      passed: true,
      exitCode: 0,
      durationMs: 50,
      timedOut: false,
    })),
    containerLogs: '',
    failurePhase: null,
    error: null,
  });
}

function roleCfg(base, role, extra = {}) {
  return { ...base, seatRole: role, ...extra };
}

function spawnMcpClient({ env = {}, args = [] } = {}) {
  const child = spawn(process.execPath, [SERVER_PATH, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = Buffer.alloc(0);
  const pending = new Map();
  child.stdout.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      const line = buf.subarray(0, nl).toString('utf8').trim();
      buf = buf.subarray(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const r = pending.get(msg.id);
      if (r) {
        pending.delete(msg.id);
        r(msg);
      }
    }
  });
  let nextId = 1;
  function sendReq(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 15_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async function init() {
    await sendReq('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
  }
  async function close() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      child.once('exit', resolve);
      try { child.stdin.end(); } catch {}
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGTERM'); } catch {}
        }
        resolve();
      }, 2000).unref();
    });
  }
  return { init, sendReq, close };
}

// -----------------------------------------------------------------------------
// P0-1: Track/Spec alignment, mismatch rejection before BAND, judge-verify skip
// -----------------------------------------------------------------------------

test('P0-1a: launch-factory-run.sh --dry-run --track dispatch aligns --spec-dir and --strict-roles for both presets', () => {
  for (const preset of ['proxy-only', '3-frontier']) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `df-p01-${preset}-`));
    const runId = `test-p01-${preset}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const runRoot = path.join(REPO_ROOT, 'runs', runId);
    const codexHome = path.join(tmpDir, 'codex-proxy');
    const chatgptHome = path.join(tmpDir, 'codex-chatgpt');
    const agyDir = path.join(tmpDir, 'agy-builder');
    try {
      const out = execFileSync(
        LAUNCH_SCRIPT,
        [
          '--preset', preset,
          '--run-id', runId,
          '--track', 'dispatch',
          '--codex-home', codexHome,
          '--chatgpt-codex-home', chatgptHome,
          '--agy-gemini-dir', agyDir,
          '--dry-run',
        ],
        { encoding: 'utf8' },
      );
      assert.match(out, /DRY_RUN_OK/);

      const codexCfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
      assert.match(codexCfg, /"--track", "dispatch"/);
      assert.match(codexCfg, /challenges\/dispatch\/spec/);
      assert.doesNotMatch(codexCfg, /challenges\/toy\/spec/);
      assert.match(codexCfg, /"--strict-roles"/);

      if (preset === '3-frontier') {
        const agyCfg = JSON.parse(fs.readFileSync(path.join(agyDir, 'config', 'mcp_config.json'), 'utf8'));
        const args = agyCfg.mcpServers.factory.args;
        assert.equal(args[args.indexOf('--track') + 1], 'dispatch');
        assert.match(args[args.indexOf('--spec-dir') + 1], /challenges\/dispatch\/spec$/);
        assert.ok(args.includes('--strict-roles'));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(runRoot, { recursive: true, force: true });
    }
  }
});

test('P0-1b: launch-factory-run.sh rejects mismatched --track dispatch --spec-dir toy/spec before creating run or calling band', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-p01-mismatch-'));
  const runId = `test-mismatch-${Date.now()}`;
  const runRoot = path.join(REPO_ROOT, 'runs', runId);
  const fakeHome = path.join(tmpDir, 'home');
  const bandSentinel = path.join(tmpDir, 'band-was-called');
  const fakeBandDir = path.join(fakeHome, '.local/bin');
  fs.mkdirSync(fakeBandDir, { recursive: true });
  const fakeBand = path.join(fakeBandDir, 'band');
  fs.writeFileSync(fakeBand, `#!/usr/bin/env bash\ntouch "${bandSentinel}"\necho "FAKE_BAND_CALLED" >&2\nexit 0\n`);
  fs.chmodSync(fakeBand, 0o755);

  try {
    const res = spawnSync(
      LAUNCH_SCRIPT,
      [
        '--preset', 'proxy-only',
        '--run-id', runId,
        '--track', 'dispatch',
        '--spec-dir', path.join(HARNESS_ROOT, 'challenges/toy/spec'),
        '--codex-home', path.join(tmpDir, 'codex'),
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: fakeHome },
      },
    );
    assert.notEqual(res.status, 0, 'Expected mismatched track/spec to fail');
    assert.match(res.stderr, /SPEC_TRACK_MISMATCH|mismatch/i);
    assert.equal(fs.existsSync(bandSentinel), false, 'band must never be invoked on spec/track mismatch');
    assert.equal(fs.existsSync(runRoot), false, 'run directory must not be created on mismatch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test('P0-1c: judge-verify.sh never prints JUDGE_VERIFY_OK when --skip-harness-run skips execution', () => {
  const { tmpDir, runRoot } = makeTempRun('df-p01-judge-');
  const resultDir = path.join(runRoot, 'result');
  const scratchDir = path.join(runRoot, 'scratch');
  const stage1Dir = path.join(resultDir, 'stage-1');
  const mandatesDir = path.join(resultDir, 'mandates');
  const roomJsonPath = path.join(tmpDir, 'room.json');

  try {
    fs.mkdirSync(stage1Dir, { recursive: true });
    fs.mkdirSync(mandatesDir, { recursive: true });
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(resultDir, 'README.md'), '# Synthetic Submission\n');
    fs.writeFileSync(path.join(resultDir, 'FACTORY.md'), '# Factory\n');
    for (const role of ['coordinator', 'builder', 'spec-auditor', 'verifier']) {
      fs.copyFileSync(
        path.join(REPO_ROOT, 'factory/mandates', `${role}.md`),
        path.join(mandatesDir, `${role}.md`),
      );
    }
    fs.writeFileSync(path.join(stage1Dir, 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python3", "-m", "http.server", "8080"]\n');
    fs.writeFileSync(path.join(stage1Dir, 'RUN.md'), '# Run\n');
    fs.writeFileSync(path.join(stage1Dir, 'server.py'), validServerPy());

    execFileSync('git', ['-C', resultDir, 'init', '-b', 'main']);
    execFileSync('git', ['-C', resultDir, 'config', 'user.name', 'test']);
    execFileSync('git', ['-C', resultDir, 'config', 'user.email', 'test@local']);
    execFileSync('git', ['-C', resultDir, 'config', 'commit.gpgsign', 'false']);
    execFileSync('git', ['-C', resultDir, 'add', '--all']);
    execFileSync('git', ['-C', resultDir, 'commit', '-m', 'stage 1']);
    execFileSync('git', ['-C', resultDir, 'tag', 'stage-1-green', 'HEAD']);

    const mkMsg = (id, senderId, senderName, content) => ({
      id,
      senderId,
      senderName,
      senderType: 'Agent',
      messageType: 'text',
      content,
      insertedAt: '2026-12-12T15:00:00Z',
      metadata: {},
      threadId: null,
    });
    fs.writeFileSync(
      roomJsonPath,
      JSON.stringify({
        exportedAt: '2026-12-12T15:01:00Z',
        filters: {},
        scope: 'full',
        room: { id: 'r1', name: 'judge-skip-test' },
        messages: [
          mkMsg('m1', 's-coord', 'coordinator', 'Start @[[s-builder]]'),
          mkMsg('m2', 's-builder', 'builder', 'Done @[[s-coord]] @[[s-ver]]'),
          mkMsg('m3', 's-aud', 'spec-auditor', 'Tests @[[s-ver]]'),
          mkMsg('m4', 's-ver', 'verifier', 'Sealed @[[s-coord]] @[[s-builder]] @[[s-aud]]'),
        ],
      }),
    );

    const res = spawnSync(
      JUDGE_SCRIPT,
      [
        '--run-root', runRoot,
        '--room-json', roomJsonPath,
        '--track', 'toy',
        '--skip-harness-run',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 0, `judge-verify --skip-harness-run failed: ${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /JUDGE_VERIFY_OK/);
    assert.match(res.stdout, /JUDGE_VERIFY_INCOMPLETE/);
    assert.match(res.stdout, /harness_run=skipped/);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// P0-2: Seal work preservation, SEALING lockouts, base drift, tree identity
// -----------------------------------------------------------------------------

test('P0-2a: dfmcp_seal rejects DIRTY_WORKTREE without deleting unsaved Builder edits', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-p02-dirty-');
  const baseCfg = parseConfig([], { DF_RUN_ROOT: runRoot });
  try {
    await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\n' }, roleCfg(baseCfg, 'coordinator'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy() }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, roleCfg(baseCfg, 'builder'));
    const com = await callJson('dfmcp_commit', { stage: 1, summary: 's1' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, roleCfg(baseCfg, 'spec-auditor'));
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, roleCfg(baseCfg, 'spec-auditor'));

    const ver = await callJson(
      'dfmcp_verify',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) }),
    );
    assert.equal(ver.ok, true);

    // Uncommitted edit after PASS.
    const newerContent = `${validServerPy()}# UNCOMMITTED_VALUABLE_WORK\n`;
    const wf = await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: newerContent }, roleCfg(baseCfg, 'builder'));
    assert.equal(wf.ok, true);

    const seal = await callJson(
      'dfmcp_seal',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier'),
    );
    assert.equal(seal.ok, false);
    assert.equal(seal.code, 'DIRTY_WORKTREE');

    const wtServer = path.join(runRoot, 'scratch/worktrees/stage-1-builder/stage-1/server.py');
    assert.equal(fs.existsSync(wtServer), true, 'Dirty Builder worktree must NOT be deleted');
    assert.match(fs.readFileSync(wtServer, 'utf8'), /UNCOMMITTED_VALUABLE_WORK/);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2b: dfmcp_seal rejects BASE_COMMIT_DRIFT and never seals mismatched main tree', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-p02-drift-');
  const baseCfg = parseConfig([], { DF_RUN_ROOT: runRoot });
  try {
    await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\n' }, roleCfg(baseCfg, 'coordinator'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy() }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, roleCfg(baseCfg, 'builder'));
    const com = await callJson('dfmcp_commit', { stage: 1, summary: 's1' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, roleCfg(baseCfg, 'spec-auditor'));
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, roleCfg(baseCfg, 'spec-auditor'));
    const ver = await callJson(
      'dfmcp_verify',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) }),
    );
    assert.equal(ver.ok, true);

    const { resultDir } = initRunDirectories({ runRoot });
    fs.writeFileSync(path.join(resultDir, 'ROGUE_EXTRA_FILE.txt'), 'unverified extra file on main\n');
    execFileSync('git', ['-C', resultDir, 'add', 'ROGUE_EXTRA_FILE.txt']);
    execFileSync('git', ['-C', resultDir, 'commit', '-m', 'advance main'], {
      env: { ...process.env, DF_MCP_INTERNAL_COMMIT: '1' },
    });

    const seal = await callJson(
      'dfmcp_seal',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier'),
    );
    assert.equal(seal.ok, false);
    assert.equal(seal.code, 'BASE_COMMIT_DRIFT');
    const tagCheck = spawnSync('git', ['-C', resultDir, 'rev-parse', '--verify', 'refs/tags/stage-1-green'], { encoding: 'utf8' });
    assert.notEqual(tagCheck.status, 0, 'stage-1-green tag must NOT be created when main drifted');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2c: SEALING state blocks writes/commits/test-registration/concurrent seals and checks tree on merge recovery', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-p02-sealing-');
  const baseCfg = parseConfig([], { DF_RUN_ROOT: runRoot });
  try {
    await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\n' }, roleCfg(baseCfg, 'coordinator'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy() }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, roleCfg(baseCfg, 'builder'));
    const com = await callJson('dfmcp_commit', { stage: 1, summary: 's1' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, roleCfg(baseCfg, 'spec-auditor'));
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, roleCfg(baseCfg, 'spec-auditor'));
    const ver = await callJson(
      'dfmcp_verify',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) }),
    );
    assert.equal(ver.ok, true);

    const { resultDir, scratchDir } = initRunDirectories({ runRoot });
    const statePath = path.join(scratchDir, 'stage-1-state.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    st.current_state = 'SEALING';
    st.active_seal = { pid: process.pid, token: 'live-seal', started_at: new Date().toISOString() };
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));

    const wRes = await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: '# edit' }, roleCfg(baseCfg, 'builder'));
    assert.equal(wRes.ok, false);
    assert.equal(wRes.code, 'SEALING_IN_PROGRESS');

    const cRes = await callJson('dfmcp_commit', { stage: 1, summary: 'blocked' }, roleCfg(baseCfg, 'builder'));
    assert.equal(cRes.ok, false);
    assert.equal(cRes.code, 'SEALING_IN_PROGRESS');

    const rRes = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, roleCfg(baseCfg, 'spec-auditor'));
    assert.equal(rRes.ok, false);
    assert.equal(rRes.code, 'SEALING_IN_PROGRESS');

    // Concurrent dfmcp_seal while another live process holds SEALING must be rejected.
    const otherCli = spawnMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'verifier' } });
    try {
      await otherCli.init();
      const s2Msg = await otherCli.sendReq('tools/call', {
        name: 'dfmcp_seal',
        arguments: { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      });
      const s2 = JSON.parse(s2Msg.result.content[0].text);
      assert.equal(s2.ok, false);
      assert.equal(s2.code, 'SEALING_IN_PROGRESS');
    } finally {
      await otherCli.close();
    }

    // Simulate a merge whose tree includes an extra file on main + dead holder PID -> recovery must REJECT!
    fs.writeFileSync(path.join(resultDir, 'EXTRA.txt'), 'mismatch\n');
    execFileSync('git', ['-C', resultDir, 'add', 'EXTRA.txt']);
    execFileSync('git', ['-C', resultDir, 'commit', '-m', 'drift before merge'], {
      env: { ...process.env, DF_MCP_INTERNAL_COMMIT: '1' },
    });
    execFileSync('git', ['-C', resultDir, 'merge', '--no-ff', '-m', 'mismatched merge', com.commit_sha], {
      env: { ...process.env, DF_MCP_INTERNAL_COMMIT: '1' },
    });
    st.active_seal = { pid: 999999, token: 'dead-seal', started_at: new Date().toISOString() };
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));

    const badRec = await callJson(
      'dfmcp_seal',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier'),
    );
    assert.equal(badRec.ok, false);
    assert.match(badRec.code, /BASE_COMMIT_DRIFT|SEAL_TREE_MISMATCH|SEAL_FAILED/);
    const tagCheck = spawnSync('git', ['-C', resultDir, 'rev-parse', '--verify', 'refs/tags/stage-1-green'], { encoding: 'utf8' });
    assert.notEqual(tagCheck.status, 0);

    // Positive crash-recovery check: restore main back to exact verified merge (^1=base, ^2=candidate, ^{tree}=candidate^{tree}) -> SEALING recovers!
    execFileSync('git', ['-C', resultDir, 'reset', '--hard', st.base_commit_sha], {
      env: { ...process.env, DF_MCP_INTERNAL_COMMIT: '1' },
    });
    execFileSync('git', ['-C', resultDir, 'merge', '--no-ff', '-m', 'clean interrupted merge', com.commit_sha], {
      env: { ...process.env, DF_MCP_INTERNAL_COMMIT: '1' },
    });
    const goodRec = await callJson(
      'dfmcp_seal',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier'),
    );
    assert.equal(goodRec.ok, true);
    assert.equal(goodRec.recovered, true);
    assert.equal(goodRec.current_state, 'SEALED');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// P0-3: Legacy v1 internal PASS must NOT migrate into a v2 official PASS
// -----------------------------------------------------------------------------

test('P0-3: v1 internal PASS state cannot satisfy v2 official mode cache or sealing', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-p03-v1-');
  try {
    const officialBaseCfg = parseConfig(
      [
        '--run-root', runRoot,
        '--track', 'toy',
        '--spec-dir', path.join(HARNESS_ROOT, 'challenges/toy/spec'),
        '--harness-root', HARNESS_ROOT,
        '--harness-python', path.join(HARNESS_ROOT, '.venv/bin/python'),
      ],
      process.env,
    );
    const { resultDir, scratchDir } = initRunDirectories({ runRoot });

    await callJson('dfmcp_prepare', { stage: 1 }, roleCfg(officialBaseCfg, 'coordinator'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy() }, roleCfg(officialBaseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, roleCfg(officialBaseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, roleCfg(officialBaseCfg, 'builder'));
    const com = await callJson('dfmcp_commit', { stage: 1, summary: 's1' }, roleCfg(officialBaseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, roleCfg(officialBaseCfg, 'spec-auditor'));
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, roleCfg(officialBaseCfg, 'spec-auditor'));

    // Replace state file with synthetic v1 unsealed internal PASS (`official_harness: null`).
    const statePath = path.join(scratchDir, 'stage-1-state.json');
    const v1State = {
      stage: 1,
      clauses_count: 2,
      test_files: ['test_stage_1.py'],
      spec_tests_sha256: reg.spec_tests_sha256,
      registered_at: '2026-12-10T20:00:00.000Z',
      verifications: {
        [`${com.commit_sha}::${reg.spec_tests_sha256}`]: {
          ok: true,
          verified_at: '2026-12-10T20:01:00.000Z',
          official_harness: null,
        },
      },
      sealed: null,
    };
    fs.writeFileSync(statePath, JSON.stringify(v1State, null, 2));

    const statusRes = await callJson('dfmcp_status', { stage: 1 }, roleCfg(officialBaseCfg, 'verifier'));
    assert.equal(statusRes.current_state, 'READY', 'v1 internal PASS must migrate to READY, never VERIFIED');
    assert.equal(statusRes.verification.valid_proof_binding_digest, null);

    const sealAttempt = await callJson(
      'dfmcp_seal',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(officialBaseCfg, 'verifier'),
    );
    assert.equal(sealAttempt.ok, false);
    assert.equal(sealAttempt.code, 'PROOF_REQUIRED');

    let gateCalled = false;
    const verifyRes = await callJson(
      'dfmcp_verify',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(officialBaseCfg, 'verifier', {
        _isolatedGateRunner: async () => {
          gateCalled = true;
          return {
            ok: false,
            resultCode: 'TEST_FAILURE',
            failurePhase: 'suites',
            error: 're-run forced',
            suites: [],
            containerLogs: '',
          };
        },
      }),
    );
    assert.equal(gateCalled, true, 'v1 internal PASS must NOT satisfy official-mode cache');
    assert.notEqual(verifyRes.cached, true);
    assert.equal(verifyRes.ok, false);

    // Historical sealed v1 remains SEALED.
    const sealedV1 = { ...v1State, sealed: { tag: 'stage-1-green', mainCommitSha: gitHead(resultDir) } };
    fs.writeFileSync(statePath, JSON.stringify(sealedV1, null, 2));
    const histStatus = await callJson('dfmcp_status', { stage: 1 }, roleCfg(officialBaseCfg, 'coordinator'));
    assert.equal(histStatus.current_state, 'SEALED');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function gitHead(repoDir) {
  return execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

// -----------------------------------------------------------------------------
// P1-4: dfmcp_status stage selection across 1 & 4 stages + prepare on SEALED stage
// -----------------------------------------------------------------------------

test('P1-4: dfmcp_status({}) accurately tracks multi-stage completion & dfmcp_prepare(1) on SEALED stage makes zero Git changes', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-p14-status-');
  const baseCfg = parseConfig([], { DF_RUN_ROOT: runRoot });
  try {
    for (let s = 1; s <= 4; s += 1) {
      await callJson('dfmcp_prepare', { stage: s, spec_text: `# Stage ${s}\n` }, roleCfg(baseCfg, 'coordinator'));
      await callJson('dfmcp_write_file', { stage: s, path: 'server.py', content: validServerPy() }, roleCfg(baseCfg, 'builder'));
      await callJson('dfmcp_write_file', { stage: s, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, roleCfg(baseCfg, 'builder'));
      await callJson('dfmcp_write_file', { stage: s, path: 'RUN.md', content: '# Run\n' }, roleCfg(baseCfg, 'builder'));
      const com = await callJson('dfmcp_commit', { stage: s, summary: `s${s}` }, roleCfg(baseCfg, 'builder'));
      await callJson('dfmcp_write_file', { stage: s, path: `test_stage_${s}.py`, content: validTestPy() }, roleCfg(baseCfg, 'spec-auditor'));
      const reg = await callJson('dfmcp_register_tests', { stage: s, clauses_count: 2 }, roleCfg(baseCfg, 'spec-auditor'));
      const ver = await callJson(
        'dfmcp_verify',
        { stage: s, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
        roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(s) }),
      );
      assert.equal(ver.ok, true);
      const seal = await callJson(
        'dfmcp_seal',
        { stage: s, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
        roleCfg(baseCfg, 'verifier'),
      );
      assert.equal(seal.ok, true);

      if (s === 1) {
        const st1 = await callJson('dfmcp_status', {}, roleCfg(baseCfg, 'coordinator'));
        assert.equal(st1.stage, 1);
        assert.equal(st1.current_state, 'SEALED');
        assert.equal(st1.readiness.ready_to_verify, false);
        assert.equal(st1.run_complete, false);
        assert.equal(st1.next_stage, 2);
        assert.ok(st1.allowed_actions.includes('dfmcp_prepare'));

        const st1Single = await callJson('dfmcp_status', {}, roleCfg(baseCfg, 'coordinator', { maxStages: 1 }));
        assert.equal(st1Single.stage, 1);
        assert.equal(st1Single.run_complete, true);
        assert.deepEqual(st1Single.allowed_actions.sort(), ['dfmcp_read_spec', 'dfmcp_status']);
        assert.doesNotMatch(st1Single.next_action, /Proceed to Stage 2/i);

        // Repeated prepare on SEALED Stage 1 must NOT recreate worktree or reset builder/stage-1.
        const { resultDir, worktreesDir } = initRunDirectories({ runRoot });
        const branchBefore = execFileSync('git', ['-C', resultDir, 'rev-parse', 'refs/heads/builder/stage-1'], { encoding: 'utf8' }).trim();
        const prepAgain = await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\n' }, roleCfg(baseCfg, 'coordinator'));
        assert.equal(prepAgain.ok, true);
        assert.equal(prepAgain.already_sealed, true);
        assert.equal(fs.existsSync(path.join(worktreesDir, 'stage-1-builder')), false, 'Must not recreate worktree for sealed stage');
        const branchAfter = execFileSync('git', ['-C', resultDir, 'rev-parse', 'refs/heads/builder/stage-1'], { encoding: 'utf8' }).trim();
        assert.equal(branchAfter, branchBefore);
      }
    }

    const st4 = await callJson('dfmcp_status', {}, roleCfg(baseCfg, 'verifier'));
    assert.equal(st4.stage, 4, 'After 4 sealed stages, dfmcp_status({}) must report Stage 4, not Stage 1');
    assert.equal(st4.current_state, 'SEALED');
    assert.equal(st4.readiness.ready_to_verify, false);
    assert.equal(st4.run_complete, true);
    assert.equal(st4.next_stage, null);
    assert.deepEqual(st4.allowed_actions.sort(), ['dfmcp_read_spec', 'dfmcp_status']);
    assert.doesNotMatch(st4.next_action, /Proceed to Stage 2/i);
    assert.match(st4.next_action, /All .*completed and sealed/i);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// P1-5: 3-strike tracking, Docker ENOENT infra class, executor crash recovery
// -----------------------------------------------------------------------------

test('P1-5a: 3 identical failures across 3 commits increment consecutive_failure_count without fabricating escalation', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-p15-3strike-');
  const baseCfg = parseConfig([], { DF_RUN_ROOT: runRoot });
  try {
    await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\n' }, roleCfg(baseCfg, 'coordinator'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, roleCfg(baseCfg, 'spec-auditor'));
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, roleCfg(baseCfg, 'spec-auditor'));

    const failingGate = async () => ({
      ok: false,
      resultCode: 'TEST_FAILURE',
      failurePhase: 'suites',
      error: 'suite failed',
      suites: [{ stage: 1, passed: false, exitCode: 1, durationMs: 50, timedOut: false, stdout: 'FAILED test_stage_1.py::test_health', stderr: '' }],
      containerLogs: '',
    });

    for (let i = 1; i <= 3; i += 1) {
      await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: `${validServerPy()}# attempt ${i}\n` }, roleCfg(baseCfg, 'builder'));
      const com = await callJson('dfmcp_commit', { stage: 1, summary: `attempt ${i}` }, roleCfg(baseCfg, 'builder'));
      const v = await callJson(
        'dfmcp_verify',
        { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
        roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: failingGate }),
      );
      assert.equal(v.ok, false);
      assert.equal(v.consecutive_failure_count, i);
      assert.equal(v.same_diagnosis_count, i);
      assert.equal(v.escalation_recommended, i === 3);
    }

    const status = await callJson('dfmcp_status', { stage: 1 }, roleCfg(baseCfg, 'coordinator'));
    assert.equal(status.retries.failure_count, 3);
    assert.equal(status.retries.consecutive_failure_count, 3);
    assert.equal(status.retries.same_diagnosis_count, 3);
    assert.equal(status.retries.escalation_recommended, true);
    assert.equal(status.retries.confirmed_escalation_count, 0, 'Escalation must NOT be fabricated without actual escalation');

    // Subsequent PASS resets streak & diagnosis counter (proven progress).
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: `${validServerPy()}# fixed\n` }, roleCfg(baseCfg, 'builder'));
    const fixCom = await callJson('dfmcp_commit', { stage: 1, summary: 'fixed' }, roleCfg(baseCfg, 'builder'));
    const passRes = await callJson(
      'dfmcp_verify',
      { stage: 1, commit_sha: fixCom.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) }),
    );
    assert.equal(passRes.ok, true);
    assert.equal(passRes.consecutive_failure_count, 0);
    assert.equal(passRes.same_diagnosis_count, 0);
    assert.equal(passRes.escalation_recommended, false);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-5b: missing docker binary (ENOENT) is INFRASTRUCTURE_ERROR, not BUILD_FAILURE', async () => {
  const { tmpDir } = makeTempRun('df-p15-enoent-');
  const stageDir = path.join(tmpDir, 'stage-1');
  const checksDir = path.join(tmpDir, 'checks');
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(path.join(checksDir, 'stage-1'), { recursive: true });
  fs.writeFileSync(path.join(stageDir, 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n');
  fs.writeFileSync(path.join(stageDir, 'RUN.md'), '# Run\n');
  fs.writeFileSync(path.join(stageDir, 'server.py'), validServerPy());
  fs.writeFileSync(path.join(checksDir, 'stage-1', 'test_stage_1.py'), validTestPy());

  try {
    const res = await runIsolatedServiceGate({
      stageDir,
      stage: 1,
      checksRootDir: checksDir,
      dockerBin: 'df-nonexistent-docker-binary-xyz',
    });
    assert.equal(res.ok, false);
    assert.equal(res.resultCode, 'INFRASTRUCTURE_ERROR');
    const diag = diagnoseFailure({
      failurePhase: res.failurePhase,
      resultCode: res.resultCode,
      error: res.error,
      stage: 1,
    });
    assert.equal(diag.category, 'INFRASTRUCTURE_FAILURE');
    assert.doesNotMatch(diag.recommended_action, /Fix Dockerfile/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-5c: uncaught executor exception moves VERIFYING -> RECOVERY cleanly with mandate-aligned guidance', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-p15-crash-');
  const baseCfg = parseConfig([], { DF_RUN_ROOT: runRoot });
  try {
    await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\n' }, roleCfg(baseCfg, 'coordinator'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy() }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, roleCfg(baseCfg, 'builder'));
    const com = await callJson('dfmcp_commit', { stage: 1, summary: 's1' }, roleCfg(baseCfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, roleCfg(baseCfg, 'spec-auditor'));
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, roleCfg(baseCfg, 'spec-auditor'));

    const crashRes = await callJson(
      'dfmcp_verify',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier', {
        _isolatedGateRunner: async () => {
          throw new Error('simulated executor crash');
        },
      }),
    );
    assert.equal(crashRes.ok, false);
    assert.equal(crashRes.result_code, 'INFRASTRUCTURE_ERROR');
    assert.equal(crashRes.current_state, 'RECOVERY');
    assert.match(crashRes.next_action, /Coordinator|jam_send/i);
    assert.doesNotMatch(crashRes.next_action, /immediately call dfmcp_verify|retry dfmcp_verify/i);

    const retryRes = await callJson(
      'dfmcp_verify',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) }),
    );
    assert.equal(retryRes.ok, true);
    assert.notEqual(retryRes.code, 'VERIFICATION_IN_PROGRESS');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// P1-6: Persisted inline spec recovery, stage-gated read_spec, strict roles
// -----------------------------------------------------------------------------

test('P1-6a: inline spec resumes via persisted scratch spec & pre-persisted read_spec enforces stage gating', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-p16-spec-');
  const specDir = path.join(tmpDir, 'specs-src');
  fs.mkdirSync(specDir, { recursive: true });
  fs.writeFileSync(path.join(specDir, 'stage-1.md'), '# Stage 1 Spec\nHello\n');
  fs.writeFileSync(path.join(specDir, 'stage-2.md'), '# Stage 2 Spec\nSecret Phase 2\n');

  try {
    // Part A: inline spec_text followed by dfmcp_prepare(stage=1) with NO spec_text and NO specDir.
    const inlineRoot = path.join(tmpDir, 'inline-run');
    const inlineCfg = parseConfig(['--run-root', inlineRoot], {});
    const p1 = await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Inline Stage 1\nBody\n' }, roleCfg(inlineCfg, 'coordinator'));
    assert.equal(p1.ok, true);
    const p1Resume = await callJson('dfmcp_prepare', { stage: 1 }, roleCfg(inlineCfg, 'coordinator'));
    assert.equal(p1Resume.ok, true);
    assert.equal(p1Resume.resumed, true);
    assert.equal(p1Resume.spec_sha256, p1.spec_sha256);

    // Tampered persisted spec triggers SPEC_CONFLICT when prepare(1) resumes from persisted spec.
    fs.writeFileSync(path.join(inlineRoot, 'scratch/specs/stage-1.md'), '# Tampered\n');
    const p1Conflict = await callJson('dfmcp_prepare', { stage: 1 }, roleCfg(inlineCfg, 'coordinator'));
    assert.equal(p1Conflict.ok, false);
    assert.equal(p1Conflict.code, 'SPEC_CONFLICT');

    // Part B: specDir with Stage 1 & 2, pre-sealing gating on dfmcp_read_spec.
    const cfg = parseConfig(['--run-root', runRoot, '--spec-dir', specDir], {});
    const s2Blocked = await callJson('dfmcp_read_spec', { stage: 2 }, roleCfg(cfg, 'coordinator'));
    assert.equal(s2Blocked.ok, false);
    assert.equal(s2Blocked.code, 'STAGE_ORDER_VIOLATION');

    const s1ReadCoord = await callJson('dfmcp_read_spec', { stage: 1 }, roleCfg(cfg, 'coordinator'));
    assert.equal(s1ReadCoord.ok, true);
    assert.equal(s1ReadCoord.spec_sha256, sha256('# Stage 1 Spec\nHello\n'));

    await callJson('dfmcp_prepare', { stage: 1 }, roleCfg(cfg, 'coordinator'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy() }, roleCfg(cfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, roleCfg(cfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, roleCfg(cfg, 'builder'));
    const com = await callJson('dfmcp_commit', { stage: 1, summary: 's1' }, roleCfg(cfg, 'builder'));
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, roleCfg(cfg, 'spec-auditor'));
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, roleCfg(cfg, 'spec-auditor'));
    await callJson(
      'dfmcp_verify',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(cfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) }),
    );
    await callJson(
      'dfmcp_seal',
      { stage: 1, commit_sha: com.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
      roleCfg(cfg, 'verifier'),
    );

    const s2ReadCoord = await callJson('dfmcp_read_spec', { stage: 2 }, roleCfg(cfg, 'coordinator'));
    assert.equal(s2ReadCoord.ok, true);
    assert.equal(s2ReadCoord.content, '# Stage 2 Spec\nSecret Phase 2\n');
    assert.equal(s2ReadCoord.spec_sha256, sha256('# Stage 2 Spec\nSecret Phase 2\n'));

    const s2BlockedBuilder = await callJson('dfmcp_read_spec', { stage: 2 }, roleCfg(cfg, 'builder'));
    assert.equal(s2BlockedBuilder.ok, false);
    assert.equal(s2BlockedBuilder.code, 'PRECONDITION_FAILED');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-6b: production launcher enables --strict-roles and wrappers enforce DF_STRICT_ROLES=1 and shell_tool=false', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-p16-strict-'));
  const runId = `test-strict-${Date.now()}`;
  const runRoot = path.join(REPO_ROOT, 'runs', runId);
  const codexHome = path.join(tmpDir, 'codex-home');
  const fakeHome = path.join(tmpDir, 'fake-home');
  const fakeBin = path.join(fakeHome, '.local/bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(
    path.join(fakeBin, 'codex'),
    '#!/usr/bin/env bash\nprintf "ENV_ROLE=%s ENV_STRICT=%s ARGS=%s\\n" "${DF_SEAT_ROLE:-}" "${DF_STRICT_ROLES:-}" "$*"\n',
  );
  fs.chmodSync(path.join(fakeBin, 'codex'), 0o755);

  try {
    execFileSync(
      LAUNCH_SCRIPT,
      ['--preset', 'proxy-only', '--run-id', runId, '--track', 'toy', '--codex-home', codexHome, '--dry-run'],
      { encoding: 'utf8' },
    );
    const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    assert.match(cfg, /"DF_STRICT_ROLES"/);
    assert.match(cfg, /"--strict-roles"/);

    // Real MCP child launched with --strict-roles rejects unset/unknown DF_SEAT_ROLE.
    for (const badRole of ['', 'unknown-role']) {
      const cli = spawnMcpClient({
        args: ['--run-root', runRoot, '--strict-roles'],
        env: badRole ? { DF_SEAT_ROLE: badRole } : { DF_SEAT_ROLE: '' },
      });
      try {
        await cli.init();
        const listed = await cli.sendReq('tools/list', {});
        assert.deepEqual(listed.result.tools, []);
        const called = await cli.sendReq('tools/call', { name: 'dfmcp_status', arguments: {} });
        const body = JSON.parse(called.result.content[0].text);
        assert.equal(body.ok, false);
        assert.equal(body.code, 'ROLE_FORBIDDEN');
      } finally {
        await cli.close();
      }
    }

    // Exercise actual shell wrapper scripts with stubbed codex binary.
    const coordCwd = path.join(tmpDir, 'coordinator');
    const verCwd = path.join(tmpDir, 'verifier');
    const audCwd = path.join(tmpDir, 'auditor');
    fs.mkdirSync(coordCwd, { recursive: true });
    fs.mkdirSync(verCwd, { recursive: true });
    fs.mkdirSync(audCwd, { recursive: true });

    const wrapEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${fakeBin}:${process.env.PATH}`,
      DF_SEAT_ROLE: '',
    };

    const outCoord = execFileSync(CODEX_SEAT_WRAPPER, ['app-server'], {
      cwd: coordCwd,
      encoding: 'utf8',
      env: { ...wrapEnv, DF_CODEX_HOME: codexHome },
    });
    assert.match(outCoord, /ENV_ROLE=coordinator ENV_STRICT=1 ARGS=.*features\.shell_tool=false/);

    const outVer = execFileSync(CHATGPT_SEAT_WRAPPER, ['app-server'], {
      cwd: verCwd,
      encoding: 'utf8',
      env: { ...wrapEnv, DF_CHATGPT_CODEX_HOME: codexHome },
    });
    assert.match(outVer, /ENV_ROLE=verifier ENV_STRICT=1 ARGS=.*features\.shell_tool=false/);

    const outAud = execFileSync(CHATGPT_SEAT_WRAPPER, ['app-server'], {
      cwd: audCwd,
      encoding: 'utf8',
      env: { ...wrapEnv, DF_CHATGPT_CODEX_HOME: codexHome },
    });
    assert.match(outAud, /ENV_ROLE=spec-auditor ENV_STRICT=1 ARGS=.*features\.shell_tool=false/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test('boundary: official prepare keeps the selected track spec on first call', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-official-spec-');
  try {
    const specDir = path.join(HARNESS_ROOT, 'challenges', 'dispatch', 'spec');
    const original = fs.readFileSync(path.join(specDir, 'stage-1.md'), 'utf8');
    const cfg = roleCfg(parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--track', 'dispatch',
      '--harness-root', HARNESS_ROOT,
      '--spec-dir', specDir,
      '--harness-python', path.join(HARNESS_ROOT, '.venv/bin/python'),
    ], {}), 'coordinator');
    assert.equal(cfg.verificationMode, 'official');

    const { scratchDir, worktreesDir } = initRunDirectories({ runRoot });
    const stored = path.join(scratchDir, 'specs', 'stage-1.md');
    fs.mkdirSync(path.dirname(stored), { recursive: true });
    fs.writeFileSync(stored, original);

    const conflict = await callJson('dfmcp_prepare', {
      stage: 1,
      spec_text: 'Intentionally different inline test spec.',
    }, cfg);
    assert.equal(conflict.ok, false, 'Different official spec was accepted');
    assert.equal(conflict.code, 'SPEC_CONFLICT');
    assert.equal(fs.readFileSync(stored, 'utf8'), original);
    assert.equal(fs.existsSync(path.join(scratchDir, 'stage-1-state.json')), false);
    assert.equal(fs.existsSync(path.join(worktreesDir, 'stage-1-builder')), false);

    const first = await callJson('dfmcp_prepare', { stage: 1, spec_text: original }, cfg);
    assert.equal(first.ok, true);
    const resume = await callJson('dfmcp_prepare', { stage: 1 }, cfg);
    assert.equal(resume.ok, true);
    const spec = await callJson('dfmcp_read_spec', { stage: 1 }, cfg);
    assert.equal(spec.spec_sha256, sha256(original));
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('boundary: completed single-stage run refuses a second stage', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-stage-limit-');
  try {
    const cfg = parseConfig(['--run-root', runRoot, '--strict-roles', '--max-stages', '1'], {});
    const coord = roleCfg(cfg, 'coordinator');
    const builder = roleCfg(cfg, 'builder');
    const auditor = roleCfg(cfg, 'spec-auditor');
    const verifier = roleCfg(cfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) });

    const invoke = async (name, args, role) => {
      const res = await callJson(name, { stage: 1, ...args }, role);
      assert.equal(res.ok, true, name + ' ' + (res.code || ''));
      return res;
    };

    await invoke('dfmcp_prepare', { spec_text: 'GET /health' }, coord);
    for (const [file, content] of Object.entries({
      'server.py': validServerPy(),
      'Dockerfile': 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n',
      'RUN.md': '# Run\n',
    })) {
      await invoke('dfmcp_write_file', { path: file, content }, builder);
    }
    const c = await invoke('dfmcp_commit', { summary: 'single stage' }, builder);
    await invoke('dfmcp_write_file', { path: 'test_stage_1.py', content: validTestPy() }, auditor);
    const t = await invoke('dfmcp_register_tests', { clauses_count: 2 }, auditor);
    const pair = { commit_sha: c.commit_sha, spec_tests_sha256: t.spec_tests_sha256 };
    await invoke('dfmcp_verify', pair, verifier);
    await invoke('dfmcp_seal', pair, verifier);

    const status = await callJson('dfmcp_status', {}, coord);
    assert.equal(status.run_complete, true);
    assert.equal(status.allowed_actions.includes('dfmcp_prepare'), false);

    const extra = await callJson('dfmcp_prepare', { stage: 2, spec_text: 'extra stage' }, coord);
    assert.equal(extra.ok, false, 'Stage 2 started after 1/1 was complete');
    const readExtra = await callJson('dfmcp_read_spec', { stage: 2 }, coord);
    assert.equal(readExtra.ok, false, 'Stage 2 spec opened beyond max_stages=1');
    const { scratchDir, worktreesDir } = initRunDirectories({ runRoot });
    assert.equal(fs.existsSync(path.join(scratchDir, 'stage-2-state.json')), false);
    assert.equal(fs.existsSync(path.join(worktreesDir, 'stage-2-builder')), false);
    assert.equal((await callJson('dfmcp_status', {}, coord)).run_complete, true);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('boundary: official prepare returns OFFICIAL_SPEC_MISSING when both source and persisted specs are missing', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-official-missing-');
  try {
    const missingSpecDir = path.join(tmpDir, 'missing-spec-dir');
    const cfg = roleCfg(parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--track', 'dispatch',
      '--harness-root', HARNESS_ROOT,
      '--spec-dir', missingSpecDir,
      '--harness-python', path.join(HARNESS_ROOT, '.venv/bin/python'),
    ], {}), 'coordinator');
    assert.equal(cfg.verificationMode, 'official');

    const res = await callJson('dfmcp_prepare', {
      stage: 1,
      spec_text: 'Arbitrary inline spec without source or persisted file.',
    }, cfg);
    assert.equal(res.ok, false, 'Arbitrary spec_text must not succeed when official specs are missing');
    assert.equal(res.code, 'OFFICIAL_SPEC_MISSING');

    const { scratchDir, worktreesDir } = initRunDirectories({ runRoot });
    assert.equal(fs.existsSync(path.join(scratchDir, 'stage-1-state.json')), false);
    assert.equal(fs.existsSync(path.join(scratchDir, 'specs', 'stage-1.md')), false);
    assert.equal(fs.existsSync(path.join(worktreesDir, 'stage-1-builder')), false);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
