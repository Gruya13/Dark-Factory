import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getToolsForRole, handleToolCall, parseConfig } from '../src/dark-factory-mcp.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const LAUNCH_SCRIPT = path.join(REPO_ROOT, 'scripts/launch-factory-run.sh');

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

function cleanupTemp(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  makeWritable(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

function roleCfg(base, role, extra = {}) {
  return { ...base, seatRole: role, ...extra };
}

async function callJson(toolName, args, config) {
  const res = await handleToolCall({ name: toolName, arguments: args }, config);
  return JSON.parse(res.content[0].text);
}

function validDockerfile() {
  return [
    'FROM python:3.12-alpine',
    'WORKDIR /app',
    'COPY . .',
    'ENV PORT=8080',
    'EXPOSE 8080',
    'CMD ["python", "-u", "server.py"]',
    '',
  ].join('\n');
}

function validServerPy(marker = 'baseline', { breakMissing = false } = {}) {
  const missingStatus = breakMissing ? 200 : 404;
  return [
    'import os',
    'from http.server import BaseHTTPRequestHandler, HTTPServer',
    'PORT = int(os.environ.get("PORT", "8080"))',
    `MARKER = "${marker}"`,
    'class H(BaseHTTPRequestHandler):',
    '    def do_GET(self):',
    '        if self.path == "/health":',
    '            self.send_response(200)',
    '            self.send_header("Content-Type", "application/json")',
    '            self.end_headers()',
    '            self.wfile.write(b\'{"status":"ok"}\')',
    '            return',
    `        self.send_response(${missingStatus})`,
    '        self.end_headers()',
    'if __name__ == "__main__":',
    '    HTTPServer(("0.0.0.0", PORT), H).serve_forever()',
    '',
  ].join('\n');
}

function validTestPy() {
  return [
    'import os, httpx',
    'BASE_URL = os.environ["BASE_URL"]',
    'def test_stage_1_health():',
    '    r = httpx.get(f"{BASE_URL}/health", timeout=2.0)',
    '    assert r.status_code == 200',
    '    assert r.json()["status"] == "ok"',
    'def test_stage_1_missing():',
    '    r = httpx.get(f"{BASE_URL}/missing", timeout=2.0)',
    '    assert r.status_code == 404',
    '',
  ].join('\n');
}

function makePassGateRunner() {
  return async ({ stage }) => ({
    ok: true,
    resultCode: 'PASS',
    failurePhase: null,
    networkIsolated: true,
    healthReadyMs: 120,
    suites: [{ stage, passed: true, exitCode: 0, durationMs: 250, timedOut: false, stdout: '2 passed', stderr: '' }],
    containerLogs: 'ok',
    error: '',
  });
}

function makeFailGateRunner(msg = 'AssertionError: optimized candidate broke constraint') {
  return async ({ stage }) => ({
    ok: false,
    resultCode: 'TEST_FAILURE',
    failurePhase: 'suites',
    networkIsolated: true,
    healthReadyMs: 120,
    suites: [{ stage, passed: false, exitCode: 1, durationMs: 250, timedOut: false, stdout: `FAILED test_stage_1.py::test_stage_1_health - ${msg}`, stderr: '' }],
    containerLogs: '',
    error: msg,
  });
}

async function setupVerifiedBaseline(runRoot, { isolatedGateRunner = makePassGateRunner() } = {}) {
  const baseCfg = {
    ...parseConfig(['--run-root', runRoot, '--strict-roles', '--enable-optimizer', '--allow-inline-spec']),
    isolatedGateRunner,
  };
  const specText = '# Stage 1\nProvide GET /health returning 200 {"status":"ok"} and optimize response speed.\n';
  const prep = await callJson('dfmcp_prepare', { stage: 1, spec_text: specText }, roleCfg(baseCfg, 'coordinator'));
  assert.equal(prep.ok, true);

  // Optimizer must be blocked BEFORE baseline passes verification
  const earlyOptWrite = await callJson(
    'dfmcp_write_file',
    { stage: 1, path: 'server.py', content: validServerPy('early') },
    roleCfg(baseCfg, 'optimizer'),
  );
  assert.equal(earlyOptWrite.ok, false);
  assert.equal(earlyOptWrite.code, 'PRECONDITION_FAILED');

  // Builder writes and commits baseline
  for (const [p, c] of [
    ['Dockerfile', validDockerfile()],
    ['server.py', validServerPy('baseline')],
    ['RUN.md', '# Stage 1\nRun locally.\n'],
  ]) {
    const w = await callJson('dfmcp_write_file', { stage: 1, path: p, content: c }, roleCfg(baseCfg, 'builder'));
    assert.equal(w.ok, true);
  }
  const commit = await callJson('dfmcp_commit', { stage: 1, summary: 'Builder Stage 1 baseline' }, roleCfg(baseCfg, 'builder'));
  assert.equal(commit.ok, true);

  // Spec-Auditor writes and locks tests
  const tw = await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, roleCfg(baseCfg, 'spec-auditor'));
  assert.equal(tw.ok, true);
  const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, roleCfg(baseCfg, 'spec-auditor'));
  assert.equal(reg.ok, true);

  // Verifier verifies baseline -> PASS + optimization_required=true
  const ver = await callJson(
    'dfmcp_verify',
    { stage: 1, commit_sha: commit.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
    roleCfg(baseCfg, 'verifier'),
  );
  assert.equal(ver.ok, true);
  assert.equal(ver.optimization_required, true);
  assert.equal(ver.baseline_commit_sha, commit.commit_sha);
  assert.match(ver.next_action, /Optimizer/i);

  // Verifier cannot seal while optimization is PENDING
  const blockedSeal = await callJson(
    'dfmcp_seal',
    { stage: 1, commit_sha: commit.commit_sha, spec_tests_sha256: reg.spec_tests_sha256 },
    roleCfg(baseCfg, 'verifier'),
  );
  assert.equal(blockedSeal.ok, false);
  assert.equal(blockedSeal.code, 'OPTIMIZATION_PENDING');

  return { baseCfg, baselineSha: commit.commit_sha, testsSha: reg.spec_tests_sha256, stageDir: prep.stageDir };
}

test('optimizer role has strict tool allowlist and parseConfig parses --enable-optimizer', () => {
  const cfgDefault = parseConfig([], {});
  assert.equal(cfgDefault.enableOptimizer, false);
  assert.equal(cfgDefault.optimizerMaxAttempts, 2);

  const cfgFlag = parseConfig(['--enable-optimizer', '--optimizer-max-attempts', '3'], {});
  assert.equal(cfgFlag.enableOptimizer, true);
  assert.equal(cfgFlag.optimizerMaxAttempts, 3);

  const cfgEnv = parseConfig([], { DF_ENABLE_OPTIMIZER: '1' });
  assert.equal(cfgEnv.enableOptimizer, true);

  const optTools = getToolsForRole('optimizer', { strictRoles: true }).map((t) => t.name).sort();
  assert.deepEqual(optTools, [
    'dfmcp_commit',
    'dfmcp_complete_optimization',
    'dfmcp_read_spec',
    'dfmcp_status',
    'dfmcp_write_file',
  ]);
});

test('optimizer gate Path 1 (SKIP): dirty worktree is cleaned and verified baseline seals cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-opt-skip-'));
  const runRoot = path.join(tmpDir, 'run');
  try {
    const { baseCfg, baselineSha, testsSha, stageDir } = await setupVerifiedBaseline(runRoot);

    // Simulate an uncommitted scratch file inside stage-1 before optimizer decides to skip
    fs.writeFileSync(path.join(stageDir, 'scratch_probe.py'), 'print("temp")\n', 'utf8');

    const skip = await callJson(
      'dfmcp_complete_optimization',
      { stage: 1, improved: false, summary: 'Baseline already optimal on unseen cases.' },
      roleCfg(baseCfg, 'optimizer'),
    );
    assert.equal(skip.ok, true);
    assert.equal(skip.optimization_status, 'SKIPPED');
    assert.equal(skip.baseline_commit_sha, baselineSha);
    assert.equal(fs.existsSync(path.join(stageDir, 'scratch_probe.py')), false);

    // Verifier seals the verified baseline immediately
    const seal = await callJson(
      'dfmcp_seal',
      { stage: 1, commit_sha: baselineSha, spec_tests_sha256: testsSha },
      roleCfg(baseCfg, 'verifier'),
    );
    assert.equal(seal.ok, true);
    assert.equal(seal.tag, 'stage-1-green');
    assert.equal(seal.candidate_commit_sha, baselineSha);
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('optimizer gate Path 2 (IMPROVED): optimizer commits with dark-factory-optimizer author, re-verifies, and seals', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-opt-win-'));
  const runRoot = path.join(tmpDir, 'run');
  try {
    const { baseCfg, baselineSha, testsSha } = await setupVerifiedBaseline(runRoot);

    const w = await callJson(
      'dfmcp_write_file',
      { stage: 1, path: 'server.py', content: validServerPy('optimized-v2') },
      roleCfg(baseCfg, 'optimizer'),
    );
    assert.equal(w.ok, true);

    const optCommit = await callJson(
      'dfmcp_commit',
      { stage: 1, summary: 'Optimize decision engine (+6.2% on unseen cases)' },
      roleCfg(baseCfg, 'optimizer'),
    );
    assert.equal(optCommit.ok, true);
    assert.notEqual(optCommit.commit_sha, baselineSha);
    assert.match(optCommit.next_action, /Verifier/i);

    const author = execFileSync(
      'git',
      ['-C', path.join(runRoot, 'result'), 'show', '-s', '--format=%an <%ae>', optCommit.commit_sha],
      { encoding: 'utf8' },
    ).trim();
    assert.equal(author, 'dark-factory-optimizer <optimizer@dark-factory.local>');

    const reVerify = await callJson(
      'dfmcp_verify',
      { stage: 1, commit_sha: optCommit.commit_sha, spec_tests_sha256: testsSha },
      roleCfg(baseCfg, 'verifier'),
    );
    assert.equal(reVerify.ok, true);
    assert.equal(reVerify.optimization?.status, 'VERIFIED_IMPROVED');
    assert.equal(reVerify.optimization_required, undefined);
    assert.match(reVerify.next_action, /dfmcp_seal/);

    const seal = await callJson(
      'dfmcp_seal',
      { stage: 1, commit_sha: optCommit.commit_sha, spec_tests_sha256: testsSha },
      roleCfg(baseCfg, 'verifier'),
    );
    assert.equal(seal.ok, true);
    assert.equal(seal.tag, 'stage-1-green');
    assert.equal(seal.candidate_commit_sha, optCommit.commit_sha);
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('optimizer gate Path 3 (AUTO ROLLBACK): 2 failed optimization commits automatically restore verified baseline for immediate seal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-opt-rb-'));
  const runRoot = path.join(tmpDir, 'run');
  try {
    const { baseCfg, baselineSha, testsSha } = await setupVerifiedBaseline(runRoot);
    const failCfg = { ...baseCfg, isolatedGateRunner: makeFailGateRunner() };

    // Attempt 1 fails real Docker pytest -> routes back to Optimizer (NOT Builder), no rollback yet
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy('broken-1', { breakMissing: true }) }, roleCfg(failCfg, 'optimizer'));
    const c1 = await callJson('dfmcp_commit', { stage: 1, summary: 'Opt attempt 1' }, roleCfg(failCfg, 'optimizer'));
    assert.equal(c1.ok, true);
    const v1 = await callJson('dfmcp_verify', { stage: 1, commit_sha: c1.commit_sha, spec_tests_sha256: testsSha }, roleCfg(failCfg, 'verifier'));
    assert.equal(v1.ok, false);
    assert.equal(v1.optimization?.status, 'NEEDS_FIX');
    assert.equal(v1.auto_rolled_back, undefined);
    assert.match(v1.next_action, /Optimizer/i);

    // Attempt 2 fails real Docker pytest -> auto-rolls back worktree & proof to verified baseline!
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy('broken-2', { breakMissing: true }) }, roleCfg(failCfg, 'optimizer'));
    const c2 = await callJson('dfmcp_commit', { stage: 1, summary: 'Opt attempt 2' }, roleCfg(failCfg, 'optimizer'));
    assert.equal(c2.ok, true);
    const v2 = await callJson('dfmcp_verify', { stage: 1, commit_sha: c2.commit_sha, spec_tests_sha256: testsSha }, roleCfg(failCfg, 'verifier'));
    assert.equal(v2.ok, false);
    assert.equal(v2.auto_rolled_back, true);
    assert.equal(v2.baseline_commit_sha, baselineSha);
    assert.equal(v2.optimization?.status, 'ROLLED_BACK');
    assert.match(v2.next_action, /dfmcp_seal/);

    // Verifier seals the restored baseline commit immediately with zero re-verification!
    const seal = await callJson('dfmcp_seal', { stage: 1, commit_sha: baselineSha, spec_tests_sha256: testsSha }, roleCfg(failCfg, 'verifier'));
    assert.equal(seal.ok, true);
    assert.equal(seal.tag, 'stage-1-green');
    assert.equal(seal.candidate_commit_sha, baselineSha);
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('launch-factory-run.sh --preset 3-frontier-5seat --fresh-seat-homes --dry-run configures all 5 seats cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-5seat-dry-'));
  const runId = `test-5seat-${Date.now()}`;
  const runRoot = path.join(REPO_ROOT, 'runs', runId);
  try {
    const out = execFileSync(
      LAUNCH_SCRIPT,
      [
        '--run-id', runId,
        '--preset', '3-frontier-5seat',
        '--track', 'toy',
        '--seat-home-root', tmpDir,
        '--fresh-seat-homes',
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    assert.match(out, /DRY_RUN_OK preset=3-frontier-5seat/);

    // All 5 mandates synced (5-seat uses full strategy-competition builder mandate)
    const mandatesDir = path.join(runRoot, 'result', 'mandates');
    const builderMandate = fs.readFileSync(path.join(mandatesDir, 'df14-builder.md'), 'utf8');
    assert.match(builderMandate, /run a disciplined strategy competition/);
    assert.match(builderMandate, /do NOT tag Verifier or Optimizer on the initial commit/);
    const optMandate = fs.readFileSync(path.join(mandatesDir, 'df14-optimizer.md'), 'utf8');
    assert.match(optMandate, /^Harness: Codex/m);
    assert.match(optMandate, /^Model: gpt-6\.3-astra/m);

    // Optimizer wrapper & seat-homes.env
    const seatHomesEnv = fs.readFileSync(path.join(runRoot, 'scratch', 'seat-homes.env'), 'utf8');
    assert.match(seatHomesEnv, /DF_OPTIMIZER_CODEX_HOME=/);
    const optWrapper = fs.readFileSync(path.join(runRoot, 'scratch', 'seat-wrappers', 'codex-optimizer.sh'), 'utf8');
    assert.match(optWrapper, /export DF_SEAT_ROLE=optimizer/);

    // MCP --enable-optimizer configured on proxy home, Antigravity home, auditor home, and optimizer home
    const proxyCfg = fs.readFileSync(path.join(tmpDir, `.codex-df-${runId}`, 'config.toml'), 'utf8');
    assert.match(proxyCfg, /--enable-optimizer/);
    const agyCfg = fs.readFileSync(path.join(tmpDir, `.gemini-df-builder-${runId}`, 'config', 'mcp_config.json'), 'utf8');
    assert.match(agyCfg, /--enable-optimizer/);

    const auditorCodexCfgPath = path.join(tmpDir, `.codex-df-chatgpt-${runId}`, 'config.toml');
    if (fs.existsSync(auditorCodexCfgPath)) {
      const auditorCfg = fs.readFileSync(auditorCodexCfgPath, 'utf8');
      assert.match(auditorCfg, /model = "gpt-6\.3-astra"/);
      assert.match(auditorCfg, /model_reasoning_effort = "medium"/);
      assert.match(auditorCfg, /shell_tool = false/);
    }

    const optCodexCfgPath = path.join(tmpDir, `.codex-df-optimizer-${runId}`, 'config.toml');
    if (fs.existsSync(optCodexCfgPath)) {
      const optCfg = fs.readFileSync(optCodexCfgPath, 'utf8');
      assert.match(optCfg, /model = "gpt-6\.3-astra"/);
      assert.match(optCfg, /model_reasoning_effort = "high"/);
      assert.match(optCfg, /--enable-optimizer/);
      assert.doesNotMatch(optCfg, /shell_tool = false/);
      assert.doesNotMatch(optCfg, /\/scratch\/auditor/);
    }
  } finally {
    cleanupTemp(tmpDir);
    cleanupTemp(runRoot);
  }
});
