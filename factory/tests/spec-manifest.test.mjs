import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleToolCall, parseConfig } from '../src/dark-factory-mcp.mjs';
import { initRunDirectories } from '../src/stage-workspace.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_PATH = path.resolve(__dirname, '../src/dark-factory-mcp.mjs');
const LAUNCH_SCRIPT = path.join(REPO_ROOT, 'scripts/launch-factory-run.sh');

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

function makeTempRun(prefix = 'df-manifest-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const runRoot = path.join(tmpDir, 'run');
  return { tmpDir, runRoot };
}

function roleCfg(base, role, extra = {}) {
  return { ...base, seatRole: role, ...extra };
}

function callJson(toolName, args, config) {
  return handleToolCall({ name: toolName, arguments: args }, config)
    .then((res) => JSON.parse(res.content[0].text));
}

function validServerPy(stageMarker = 'v1') {
  return [
    'import os',
    'from http.server import BaseHTTPRequestHandler, HTTPServer',
    'PORT = int(os.environ.get("PORT", "8080"))',
    'class H(BaseHTTPRequestHandler):',
    '    def do_GET(self):',
    '        if self.path == "/health":',
    '            self.send_response(200)',
    '            self.send_header("Content-Type", "application/json")',
    '            self.end_headers()',
    `            self.wfile.write(b'{"status":"ok","stage":"${stageMarker}"}')`,
    '            return',
    '        self.send_response(404)',
    '        self.end_headers()',
    'if __name__ == "__main__":',
    '    HTTPServer(("0.0.0.0", PORT), H).serve_forever()',
    '',
  ].join('\n');
}

function validTestPy(stage = 1) {
  return [
    'import os, httpx',
    'BASE_URL = os.environ["BASE_URL"]',
    `def test_stage_${stage}_health():`,
    '    r = httpx.get(f"{BASE_URL}/health", timeout=2.0)',
    '    assert r.status_code == 200',
    '    assert r.json()["status"] == "ok"',
    `def test_stage_${stage}_not_found():`,
    '    r = httpx.get(f"{BASE_URL}/missing", timeout=2.0)',
    '    assert r.status_code == 404',
    '',
  ].join('\n');
}

function okGateRunner(stage = 1) {
  return async () => ({
    ok: true,
    resultCode: 'PASS',
    stage,
    networkIsolated: true,
    healthReadyMs: 80,
    suites: Array.from({ length: stage }, (_, idx) => ({
      stage: idx + 1,
      passed: true,
      exitCode: 0,
      durationMs: 40,
      timedOut: false,
    })),
    containerLogs: '',
    failurePhase: null,
    error: null,
  });
}

function timeoutGateRunner(stage = 3) {
  return async () => ({
    ok: false,
    resultCode: 'TIMEOUT',
    stage,
    networkIsolated: true,
    healthReadyMs: 80,
    suites: [],
    containerLogs: 'Verification exceeded execution budget',
    failurePhase: 'TEST',
    timedOut: true,
    error: 'Verification exceeded stage test budget',
  });
}

function spawnMcpClient({ env = {}, args = [] } = {}) {
  const child = spawn(process.execPath, [SERVER_PATH, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = Buffer.alloc(0);
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      const line = buf.subarray(0, nl).toString('utf8').trim();
      buf = buf.subarray(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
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
      clientInfo: { name: 'spec-manifest-test', version: '1.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
  }
  async function callTool(name, toolArgs = {}) {
    const res = await sendReq('tools/call', { name, arguments: toolArgs });
    assert.ok(res.result, `Expected MCP result for ${name}, got ${JSON.stringify(res)}`);
    return JSON.parse(res.result.content[0].text);
  }
  async function close() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      child.once('exit', resolve);
      child.stdin.end();
      setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGTERM');
      }, 1000);
    });
  }
  return { init, callTool, close };
}

test('manifest-lock: LASTROW Stage 3 HISTORY AND EXTENSION & Stage 4 WEB UI rejected, Coordinator restart loads BOX OFFICE through RECOVERY', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-lastrow-repro-');
  const specDir = path.join(tmpDir, 'lastrow-spec');
  fs.mkdirSync(specDir, { recursive: true });
  const specs = {
    1: '# Stage 1 — SEAT RESERVATION\nImplement concurrent seat holds and idempotency keys.\n',
    2: '# Stage 2 — CONFIRM AND CANCEL\nImplement confirm, cancel, virtual clock expiry.\n',
    3: '# Stage 3 — BOX OFFICE\nImplement interactive Playwright box office seat selection and purchase.\n',
    4: '# Stage 4 — ATOMIC MOVE AND EVENTS\nImplement atomic move, /events log, and /data persistence across SIGKILL.\n',
  };
  for (const [stageNum, text] of Object.entries(specs)) {
    fs.writeFileSync(path.join(specDir, `stage-${stageNum}.md`), text, 'utf8');
  }

  let coord1;
  let coord2;
  try {
    const manifestMod = await import('../src/spec-manifest.mjs');
    const dirs = initRunDirectories({ runRoot });
    const manifest = manifestMod.createSpecManifest({
      scratchDir: dirs.scratchDir,
      specDir,
      stages: [1, 2, 3, 4],
      verificationMode: 'internal',
    });
    assert.equal(fs.existsSync(manifest.manifestPath), true);

    const commonArgs = [
      '--run-root', runRoot,
      '--strict-roles',
      '--max-stages', '4',
      '--spec-dir', specDir,
      '--spec-manifest', manifest.manifestPath,
    ];
    const baseCfg = parseConfig(commonArgs, {});

    coord1 = spawnMcpClient({ args: [...commonArgs, '--role', 'coordinator'] });
    await coord1.init();

    // Complete Stage 1 and Stage 2 cleanly.
    for (const stage of [1, 2]) {
      const prep = await coord1.callTool('dfmcp_prepare', { stage });
      assert.equal(prep.ok, true, `prepare stage ${stage} failed: ${JSON.stringify(prep)}`);

      const builder = roleCfg(baseCfg, 'builder');
      const auditor = roleCfg(baseCfg, 'spec-auditor');
      const verifier = roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(stage) });

      await callJson('dfmcp_write_file', { stage, path: 'server.py', content: validServerPy(`s${stage}`) }, builder);
      if (stage === 1) {
        await callJson('dfmcp_write_file', {
          stage,
          path: 'Dockerfile',
          content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n',
        }, builder);
        await callJson('dfmcp_write_file', { stage, path: 'RUN.md', content: '# Run\n' }, builder);
      }
      const c = await callJson('dfmcp_commit', { stage, summary: `stage ${stage}` }, builder);
      assert.equal(c.ok, true);

      await callJson('dfmcp_write_file', { stage, path: `test_stage_${stage}.py`, content: validTestPy(stage) }, auditor);
      const t = await callJson('dfmcp_register_tests', { stage, clauses_count: 1 }, auditor);
      assert.equal(t.ok, true);

      const v = await callJson('dfmcp_verify', {
        stage,
        commit_sha: c.commit_sha,
        spec_tests_sha256: t.spec_tests_sha256,
      }, verifier);
      assert.equal(v.ok, true);

      const s = await callJson('dfmcp_seal', {
        stage,
        commit_sha: c.commit_sha,
        spec_tests_sha256: t.spec_tests_sha256,
      }, verifier);
      assert.equal(s.ok, true);
    }

    // Simulate Coordinator restart after Stage 2 seal.
    await coord1.close();
    coord2 = spawnMcpClient({ args: [...commonArgs, '--role', 'coordinator'] });
    await coord2.init();

    const statusBefore3 = await coord2.callTool('dfmcp_status', {});
    assert.equal(statusBefore3.stage, 2);
    assert.equal(statusBefore3.next_stage, 3);

    // Coordinator can read Stage 3 manifest spec directly before calling dfmcp_prepare(3).
    const readBoxOffice = await coord2.callTool('dfmcp_read_spec', { stage: 3 });
    assert.equal(readBoxOffice.ok, true);
    assert.equal(readBoxOffice.content, specs[3]);
    assert.equal(readBoxOffice.spec_sha256, sha256(specs[3]));

    // Mid-run spec substitution attempt: Stage 3 "HISTORY AND EXTENSION" must be rejected cleanly.
    const hijack3 = await coord2.callTool('dfmcp_prepare', {
      stage: 3,
      spec_text: '# Stage 3 — HISTORY AND EXTENSION\nProvide read-only history list and extend hold.\n',
    });
    assert.equal(hijack3.ok, false);
    assert.equal(hijack3.code, 'SPEC_CONFLICT');
    assert.equal(fs.existsSync(path.join(dirs.scratchDir, 'stage-3-state.json')), false);
    assert.equal(fs.existsSync(path.join(dirs.worktreesDir, 'stage-3-builder')), false);
    assert.equal(fs.readFileSync(path.join(dirs.scratchDir, 'specs', 'stage-3.md'), 'utf8'), specs[3]);

    // Preparing Stage 3 from manifest succeeds.
    const prep3 = await coord2.callTool('dfmcp_prepare', { stage: 3 });
    assert.equal(prep3.ok, true);
    assert.equal(prep3.spec_sha256, sha256(specs[3]));

    const builder3 = roleCfg(baseCfg, 'builder');
    const auditor3 = roleCfg(baseCfg, 'spec-auditor');
    await callJson('dfmcp_write_file', { stage: 3, path: 'server.py', content: validServerPy('s3') }, builder3);
    const c3 = await callJson('dfmcp_commit', { stage: 3, summary: 'stage 3 box office' }, builder3);
    assert.equal(c3.ok, true);

    await callJson('dfmcp_write_file', { stage: 3, path: 'test_stage_3.py', content: validTestPy(3) }, auditor3);
    const t3 = await callJson('dfmcp_register_tests', { stage: 3, clauses_count: 1 }, auditor3);
    assert.equal(t3.ok, true);

    // Timeout puts Stage 3 into RECOVERY, then recovery PASS leads to SEALED.
    const verifierTimeout = roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: timeoutGateRunner(3) });
    const v3Timeout = await callJson('dfmcp_verify', {
      stage: 3,
      commit_sha: c3.commit_sha,
      spec_tests_sha256: t3.spec_tests_sha256,
    }, verifierTimeout);
    assert.equal(v3Timeout.ok, false);
    assert.equal(v3Timeout.current_state, 'RECOVERY');

    const statusRecovery = await coord2.callTool('dfmcp_status', { stage: 3 });
    assert.equal(statusRecovery.current_state, 'RECOVERY');

    const verifierOk3 = roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(3) });
    const v3Pass = await callJson('dfmcp_verify', {
      stage: 3,
      commit_sha: c3.commit_sha,
      spec_tests_sha256: t3.spec_tests_sha256,
    }, verifierOk3);
    assert.equal(v3Pass.ok, true);
    assert.equal(v3Pass.current_state, 'VERIFIED');

    const seal3 = await callJson('dfmcp_seal', {
      stage: 3,
      commit_sha: c3.commit_sha,
      spec_tests_sha256: t3.spec_tests_sha256,
    }, verifierOk3);
    assert.equal(seal3.ok, true);
    assert.equal(seal3.current_state, 'SEALED');

    // Stage 4 read works and "WEB UI" substitution is rejected without touching worktree/state.
    const readStage4 = await coord2.callTool('dfmcp_read_spec', { stage: 4 });
    assert.equal(readStage4.ok, true);
    assert.equal(readStage4.content, specs[4]);

    const hijack4 = await coord2.callTool('dfmcp_prepare', {
      stage: 4,
      spec_text: '# Stage 4 — WEB UI\nRender read-only reservation HTML dashboard.\n',
    });
    assert.equal(hijack4.ok, false);
    assert.equal(hijack4.code, 'SPEC_CONFLICT');
    assert.equal(fs.existsSync(path.join(dirs.scratchDir, 'stage-4-state.json')), false);
    assert.equal(fs.existsSync(path.join(dirs.worktreesDir, 'stage-4-builder')), false);
    assert.equal(fs.readFileSync(path.join(dirs.scratchDir, 'specs', 'stage-4.md'), 'utf8'), specs[4]);
  } finally {
    if (coord1) await coord1.close().catch(() => {});
    if (coord2) await coord2.close().catch(() => {});
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('manifest-lock: register_tests, verify, and seal enforce manifest spec identity and reject missing source', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-manifest-enforce-');
  const specDir = path.join(tmpDir, 'specs');
  fs.mkdirSync(specDir, { recursive: true });
  const stage1Text = '# Stage 1\nOriginal Stage 1 locked spec.\n';
  fs.writeFileSync(path.join(specDir, 'stage-1.md'), stage1Text, 'utf8');

  try {
    const manifestMod = await import('../src/spec-manifest.mjs');
    const dirs = initRunDirectories({ runRoot });
    // Intentionally lock only stage 1 so stage 2 has no manifest source.
    const manifest = manifestMod.createSpecManifest({
      scratchDir: dirs.scratchDir,
      specDir,
      stages: [1],
      verificationMode: 'internal',
    });

    const cfg = parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--max-stages', '2',
      '--spec-dir', specDir,
      '--spec-manifest', manifest.manifestPath,
    ], {});

    const coord = roleCfg(cfg, 'coordinator');
    const builder = roleCfg(cfg, 'builder');
    const auditor = roleCfg(cfg, 'spec-auditor');
    const verifier = roleCfg(cfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) });

    assert.equal((await callJson('dfmcp_prepare', { stage: 1 }, coord)).ok, true);
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy('m1') }, builder);
    await callJson('dfmcp_write_file', {
      stage: 1,
      path: 'Dockerfile',
      content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n',
    }, builder);
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, builder);
    const c1 = await callJson('dfmcp_commit', { stage: 1, summary: 'stage 1 commit' }, builder);
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy(1) }, auditor);

    // 1. Tampered state.spec_sha256 must fail at register_tests, verify, and seal.
    const statePath = path.join(dirs.scratchDir, 'stage-1-state.json');
    const realState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const tamperedState = { ...realState, spec_sha256: sha256('tampered-spec') };
    fs.writeFileSync(statePath, JSON.stringify(tamperedState, null, 2));

    const regConflict = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 1 }, auditor);
    assert.equal(regConflict.ok, false);
    assert.equal(regConflict.code, 'SPEC_CONFLICT');

    // Restore valid state to register & pass verify, then tamper before verify and before seal.
    fs.writeFileSync(statePath, JSON.stringify(realState, null, 2));
    const t1 = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 1 }, auditor);
    assert.equal(t1.ok, true);

    const stateAfterReg = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    fs.writeFileSync(statePath, JSON.stringify({ ...stateAfterReg, spec_sha256: sha256('tampered-verify') }, null, 2));
    const verifyConflict = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: c1.commit_sha,
      spec_tests_sha256: t1.spec_tests_sha256,
    }, verifier);
    assert.equal(verifyConflict.ok, false);
    assert.equal(verifyConflict.code, 'SPEC_CONFLICT');

    fs.writeFileSync(statePath, JSON.stringify(stateAfterReg, null, 2));
    const v1 = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: c1.commit_sha,
      spec_tests_sha256: t1.spec_tests_sha256,
    }, verifier);
    assert.equal(v1.ok, true);

    const stateAfterVerify = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    fs.writeFileSync(statePath, JSON.stringify({ ...stateAfterVerify, spec_sha256: sha256('tampered-seal') }, null, 2));
    const sealConflict = await callJson('dfmcp_seal', {
      stage: 1,
      commit_sha: c1.commit_sha,
      spec_tests_sha256: t1.spec_tests_sha256,
    }, verifier);
    assert.equal(sealConflict.ok, false);
    assert.equal(sealConflict.code, 'SPEC_CONFLICT');

    // 2. Deleted scratch/specs/stage-1.md (and missing source) blocks seal with SPEC_SOURCE_MISSING and prevents green tag.
    fs.writeFileSync(statePath, JSON.stringify(stateAfterVerify, null, 2));
    const scratchSpec1 = path.join(dirs.scratchDir, 'specs', 'stage-1.md');
    fs.chmodSync(scratchSpec1, 0o644);
    fs.unlinkSync(scratchSpec1);
    fs.unlinkSync(path.join(specDir, 'stage-1.md'));

    const sealMissingSource = await callJson('dfmcp_seal', {
      stage: 1,
      commit_sha: c1.commit_sha,
      spec_tests_sha256: t1.spec_tests_sha256,
    }, verifier);
    assert.equal(sealMissingSource.ok, false);
    assert.equal(sealMissingSource.code, 'SPEC_SOURCE_MISSING');

    // Restore stage-1 source so Stage 1 can seal, then confirm Stage 2 missing from manifest blocks read/prepare.
    fs.writeFileSync(path.join(specDir, 'stage-1.md'), stage1Text, 'utf8');
    fs.writeFileSync(scratchSpec1, stage1Text, 'utf8');
    const sealOk1 = await callJson('dfmcp_seal', {
      stage: 1,
      commit_sha: c1.commit_sha,
      spec_tests_sha256: t1.spec_tests_sha256,
    }, verifier);
    assert.equal(sealOk1.ok, true);

    const readStage2 = await callJson('dfmcp_read_spec', { stage: 2 }, coord);
    assert.equal(readStage2.ok, false);
    assert.equal(readStage2.code, 'SPEC_SOURCE_MISSING');

    const prepStage2 = await callJson('dfmcp_prepare', { stage: 2, spec_text: '# Ad-hoc hijack\n' }, coord);
    assert.equal(prepStage2.ok, false);
    assert.equal(prepStage2.code, 'SPEC_SOURCE_MISSING');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('manifest-lock: launch-factory-run.sh writes manifest.json for internal --spec-dir, rejects missing stage spec, and sets --allow-inline-spec for ad-hoc mode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-launch-manifest-'));
  const createdRunRoots = [];
  const unique = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  try {
    const specDir = path.join(tmpDir, 'specs');
    fs.mkdirSync(specDir, { recursive: true });
    for (const s of [1, 2, 3, 4]) {
      fs.writeFileSync(path.join(specDir, `stage-${s}.md`), `# Stage ${s}\nSpec ${s}\n`, 'utf8');
    }

    // 1. Both presets in internal --spec-dir mode create scratch/specs/manifest.json and pass --spec-manifest.
    for (const preset of ['proxy-only', '3-frontier']) {
      const runId = `test-manifest-${preset}-${unique}`;
      const runRoot = path.join(REPO_ROOT, 'runs', runId);
      createdRunRoots.push(runRoot);
      const fakeAgyHome = path.join(tmpDir, `agy-${preset}`);
      const fakeCodexHome = path.join(tmpDir, `codex-${preset}`);
      const fakeChatgptHome = path.join(tmpDir, `chatgpt-${preset}`);
      const res = spawnSync('bash', [
        LAUNCH_SCRIPT,
        '--dry-run',
        '--preset', preset,
        '--run-id', runId,
        '--track', '',
        '--spec-dir', specDir,
        '--agy-gemini-dir', fakeAgyHome,
        '--codex-home', fakeCodexHome,
        '--chatgpt-codex-home', fakeChatgptHome,
      ], { encoding: 'utf8' });
      assert.equal(res.status, 0, `${preset} dry-run failed: ${res.stderr}\n${res.stdout}`);
      assert.match(res.stdout, /DRY_RUN_OK/);

      const manifestFile = path.join(runRoot, 'scratch/specs/manifest.json');
      assert.equal(fs.existsSync(manifestFile), true, `Missing manifest.json for ${preset}`);
      const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      assert.equal(parsed.verification_mode, 'internal');
      assert.deepEqual(Object.keys(parsed.stages).sort(), ['1', '2', '3', '4']);
      assert.equal(parsed.stages['3'].sha256, sha256('# Stage 3\nSpec 3\n'));

      const codexConfig = fs.readFileSync(path.join(fakeCodexHome, 'config.toml'), 'utf8');
      assert.match(codexConfig, /--spec-manifest/);
      if (preset === '3-frontier') {
        const agyConfig = fs.readFileSync(path.join(fakeAgyHome, 'config', 'mcp_config.json'), 'utf8');
        assert.match(agyConfig, /--spec-manifest/);
      }
    }

    // 2. Missing stage spec in internal --spec-dir fails upfront with SPEC_SOURCE_MISSING before room creation.
    const partialSpecDir = path.join(tmpDir, 'partial-specs');
    fs.mkdirSync(partialSpecDir, { recursive: true });
    fs.writeFileSync(path.join(partialSpecDir, 'stage-1.md'), '# Stage 1 only\n', 'utf8');
    const missingRunId = `test-manifest-missing-${unique}`;
    createdRunRoots.push(path.join(REPO_ROOT, 'runs', missingRunId));
    const missingRes = spawnSync('bash', [
      LAUNCH_SCRIPT,
      '--dry-run',
      '--preset', '3-frontier',
      '--run-id', missingRunId,
      '--track', '',
      '--spec-dir', partialSpecDir,
      '--stages', '1 2',
      '--agy-gemini-dir', path.join(tmpDir, 'agy-missing'),
      '--codex-home', path.join(tmpDir, 'codex-missing'),
      '--chatgpt-codex-home', path.join(tmpDir, 'chatgpt-missing'),
    ], { encoding: 'utf8' });
    assert.notEqual(missingRes.status, 0);
    assert.match(missingRes.stderr + missingRes.stdout, /SPEC_SOURCE_MISSING/);

    // 3. Conflicting --spec-dir + --allow-inline-spec is rejected.
    const conflictRunId = `test-manifest-conflict-${unique}`;
    createdRunRoots.push(path.join(REPO_ROOT, 'runs', conflictRunId));
    const conflictRes = spawnSync('bash', [
      LAUNCH_SCRIPT,
      '--dry-run',
      '--run-id', conflictRunId,
      '--track', '',
      '--spec-dir', specDir,
      '--allow-inline-spec',
    ], { encoding: 'utf8' });
    assert.notEqual(conflictRes.status, 0);

    // 4. Explicit ad-hoc mode sets --allow-inline-spec without creating manifest.json.
    const adhocRunId = `test-manifest-adhoc-${unique}`;
    const adhocRun = path.join(REPO_ROOT, 'runs', adhocRunId);
    createdRunRoots.push(adhocRun);
    const fakeAgyAdhoc = path.join(tmpDir, 'agy-adhoc');
    const fakeCodexAdhoc = path.join(tmpDir, 'codex-adhoc');
    const adhocRes = spawnSync('bash', [
      LAUNCH_SCRIPT,
      '--dry-run',
      '--preset', '3-frontier',
      '--run-id', adhocRunId,
      '--track', '',
      '--allow-inline-spec',
      '--agy-gemini-dir', fakeAgyAdhoc,
      '--codex-home', fakeCodexAdhoc,
      '--chatgpt-codex-home', path.join(tmpDir, 'chatgpt-adhoc'),
    ], { encoding: 'utf8' });
    assert.equal(adhocRes.status, 0, adhocRes.stderr);
    assert.equal(fs.existsSync(path.join(adhocRun, 'scratch/specs/manifest.json')), false);
    assert.match(fs.readFileSync(path.join(fakeAgyAdhoc, 'config', 'mcp_config.json'), 'utf8'), /--allow-inline-spec/);
    assert.match(fs.readFileSync(path.join(fakeCodexAdhoc, 'config.toml'), 'utf8'), /--allow-inline-spec/);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const r of createdRunRoots) {
      makeWritable(r);
      fs.rmSync(r, { recursive: true, force: true });
    }
  }
});

test('gate-contract: dfmcp_prepare, dfmcp_read_spec, and dfmcp_status expose generic AUDITOR_GATE_CONTRACT for spec-auditor without modifying frozen mandates', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-gate-contract-');
  try {
    const cfg = parseConfig(['--run-root', runRoot, '--strict-roles', '--allow-inline-spec'], {});
    const coord = roleCfg(cfg, 'coordinator');
    const builder = roleCfg(cfg, 'builder');
    const auditor = roleCfg(cfg, 'spec-auditor');

    const prep = await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\nGET /health -> 200\n' }, coord);
    assert.equal(prep.ok, true);
    assert.equal(prep.auditor_gate_contract?.execution_model, 'single_shared_container_no_restart');
    assert.ok(Array.isArray(prep.auditor_gate_contract?.rules) && prep.auditor_gate_contract.rules.length >= 4);

    const audStatus = await callJson('dfmcp_status', { stage: 1 }, auditor);
    assert.equal(audStatus.ok, true);
    assert.equal(audStatus.gate_contract?.execution_model, 'single_shared_container_no_restart');

    const audSpec = await callJson('dfmcp_read_spec', { stage: 1 }, auditor);
    assert.equal(audSpec.ok, true);
    assert.equal(audSpec.gate_contract?.execution_model, 'single_shared_container_no_restart');

    const builderStatus = await callJson('dfmcp_status', { stage: 1 }, builder);
    assert.equal(builderStatus.gate_contract, undefined);

    // Ensure exposed contract stays strictly generic (no track/challenge terms).
    const combinedRules = JSON.stringify(audSpec.gate_contract).toLowerCase();
    for (const forbidden of ['ledger', 'ticketdrop', 'lastrow', 'dispatch', 'dossier', 'shiftboard']) {
      assert.equal(combinedRules.includes(forbidden), false, `Found track-specific term: ${forbidden}`);
    }
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('official-friction: official dispatch prepare rejects truncated inline spec_text with actionable next_action, accepts CRLF/whitespace-trimmed exact spec, and recovers cleanly via omit-spec_text + dfmcp_read_spec', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-official-friction-');
  const harnessRoot = path.join(REPO_ROOT, 'arena/tlv-buildathon-2026');
  const specDir = path.join(harnessRoot, 'challenges/dispatch/spec');
  const original = fs.readFileSync(path.join(specDir, 'stage-1.md'), 'utf8');
  try {
    const base = parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--track', 'dispatch',
      '--harness-root', harnessRoot,
      '--spec-dir', specDir,
      '--harness-python', path.join(harnessRoot, '.venv/bin/python'),
    ], {});
    const coord = roleCfg(base, 'coordinator');

    const initialStatus = await callJson('dfmcp_status', {}, coord);
    assert.equal(initialStatus.ok, true);
    assert.equal(initialStatus.spec_locked, true);
    assert.match(initialStatus.next_action, /WITHOUT spec_text/i);

    // 1. Truncated inline spec (missing first 3 opening lines, like ledger Coordinator glitch) is rejected with actionable recovery.
    const truncatedSpec = original.split('\n').slice(3).join('\n');
    const conflict = await callJson('dfmcp_prepare', { stage: 1, spec_text: truncatedSpec }, coord);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'SPEC_CONFLICT');
    assert.match(conflict.next_action || '', /WITHOUT spec_text/i);
    assert.match(conflict.next_action || '', /dfmcp_read_spec/);

    // 2. Same spec differing only in CRLF / outer whitespace succeeds while preserving canonical SHA-256.
    const crlfWrapped = `\n  ${original.replace(/\n/g, '\r\n')}  \r\n`;
    const okCrlf = await callJson('dfmcp_prepare', { stage: 1, spec_text: crlfWrapped }, coord);
    assert.equal(okCrlf.ok, true);
    assert.equal(okCrlf.spec_sha256, sha256(original));

    // 3. Omitting spec_text resumes identically and dfmcp_read_spec returns exact canonical text.
    const resumed = await callJson('dfmcp_prepare', { stage: 1 }, coord);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.spec_sha256, sha256(original));

    const readSpec = await callJson('dfmcp_read_spec', { stage: 1 }, coord);
    assert.equal(readSpec.ok, true);
    assert.equal(readSpec.spec_sha256, sha256(original));
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('prepare-compact: dfmcp_prepare truncates >2KB specText while keeping full digest, bytes, and short-dispatch next_action', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-prepare-compact-');
  const specDir = path.join(tmpDir, 'specs');
  fs.mkdirSync(specDir, { recursive: true });
  const largeSpec = `# Stage 1 Large Spec\n${'Requirement line with details.\n'.repeat(480)}`;
  assert.ok(Buffer.byteLength(largeSpec, 'utf8') > 14_000);
  fs.writeFileSync(path.join(specDir, 'stage-1.md'), largeSpec, 'utf8');

  try {
    const manifestMod = await import('../src/spec-manifest.mjs');
    const dirs = initRunDirectories({ runRoot });
    const manifest = manifestMod.createSpecManifest({
      scratchDir: dirs.scratchDir,
      specDir,
      stages: [1],
      verificationMode: 'internal',
    });
    const baseCfg = parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--spec-dir', specDir,
      '--spec-manifest', manifest.manifestPath,
    ], {});
    const coord = roleCfg(baseCfg, 'coordinator');

    const prep = await callJson('dfmcp_prepare', { stage: 1 }, coord);
    assert.equal(prep.ok, true);
    assert.equal(prep.spec_text_truncated, true);
    assert.ok(prep.specText.length < 700, `Expected compact preview < 700 chars, got ${prep.specText.length}`);
    assert.equal(prep.spec_bytes, Buffer.byteLength(largeSpec, 'utf8'));
    assert.equal(prep.spec_chars, Array.from(largeSpec).length);
    assert.equal(prep.recommended_chunk_limit, 3500);
    assert.ok(prep.total_chunks >= 4, `Expected total_chunks >= 4, got ${prep.total_chunks}`);
    assert.equal(prep.spec_sha256, sha256(largeSpec));
    assert.match(prep.next_action || '', /Part k\//);
    assert.match(prep.next_action || '', /dfmcp_read_spec/);
    assert.match(prep.next_action || '', /NEVER write Verifier's @handle/i);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('superseded-tests: register_tests validates superseded_tests.json, binds it into spec_tests_sha256, and verify forwards supersededNodeIdsByStage & recovery guidance', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-superseded-');
  let capturedSuperseded = null;
  try {
    const cfg = parseConfig(['--run-root', runRoot, '--strict-roles', '--allow-inline-spec', '--max-stages', '2'], {});
    const coord = roleCfg(cfg, 'coordinator');
    const builder = roleCfg(cfg, 'builder');
    const auditor = roleCfg(cfg, 'spec-auditor');
    const verifierOk1 = roleCfg(cfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) });

    assert.equal((await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\nStrict rule.\n' }, coord)).ok, true);
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy('s1') }, builder);
    await callJson('dfmcp_write_file', {
      stage: 1,
      path: 'Dockerfile',
      content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n',
    }, builder);
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, builder);
    const c1 = await callJson('dfmcp_commit', { stage: 1, summary: 's1' }, builder);
    assert.equal(c1.ok, true);

    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy(1) }, auditor);

    // 1. superseded_tests.json is forbidden on Stage 1.
    const sup1Write = await callJson('dfmcp_write_file', {
      stage: 1,
      path: 'superseded_tests.json',
      content: JSON.stringify({ superseded: [{ stage: 1, nodeid: 'test_stage_1.py::test_stage_1_health', reason: 'invalid on stage 1' }] }),
    }, auditor);
    assert.equal(sup1Write.ok, true);
    const sup1Reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, auditor);
    assert.equal(sup1Reg.ok, false);
    assert.equal(sup1Reg.code, 'PRECONDITION_FAILED');
    fs.unlinkSync(sup1Write.full_path);

    const t1 = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, auditor);
    assert.equal(t1.ok, true);
    assert.equal((await callJson('dfmcp_verify', { stage: 1, commit_sha: c1.commit_sha, spec_tests_sha256: t1.spec_tests_sha256 }, verifierOk1)).ok, true);
    assert.equal((await callJson('dfmcp_seal', { stage: 1, commit_sha: c1.commit_sha, spec_tests_sha256: t1.spec_tests_sha256 }, verifierOk1)).ok, true);

    // Prepare Stage 2 & check AUDITOR_GATE_CONTRACT mentions implementation_stage / superseded_tests.json.
    const prep2 = await callJson('dfmcp_prepare', { stage: 2, spec_text: '# Stage 2\nRelaxes Stage 1 rule.\n' }, coord);
    assert.equal(prep2.ok, true);
    assert.match(JSON.stringify(prep2.auditor_gate_contract), /superseded_tests\.json/);

    await callJson('dfmcp_write_file', { stage: 2, path: 'server.py', content: validServerPy('s2') }, builder);
    const c2 = await callJson('dfmcp_commit', { stage: 2, summary: 's2' }, builder);
    assert.equal(c2.ok, true);
    await callJson('dfmcp_write_file', { stage: 2, path: 'test_stage_2.py', content: validTestPy(2) }, auditor);

    // 2. Reject invalid schemas on Stage 2 (target stage >= 2, short reason, missing file).
    for (const badObj of [
      { superseded: [{ stage: 2, nodeid: 'test_stage_2.py::test_stage_2_health', reason: 'cannot target stage 2' }] },
      { superseded: [{ stage: 1, nodeid: 'test_stage_1.py::test_stage_1_health', reason: 'short' }] },
      { superseded: [{ stage: 1, nodeid: 'nonexistent.py::test_x', reason: 'Stage 2 spec explicitly relaxes this rule.' }] },
    ]) {
      const wBad = await callJson('dfmcp_write_file', {
        stage: 2,
        path: 'superseded_tests.json',
        content: JSON.stringify(badObj),
      }, auditor);
      const rBad = await callJson('dfmcp_register_tests', { stage: 2, clauses_count: 2 }, auditor);
      assert.equal(rBad.ok, false);
      assert.equal(rBad.code, 'PRECONDITION_FAILED');
      fs.unlinkSync(wBad.full_path);
    }

    // 3. Register Stage 2 without overrides; frozen Stage 1 failure + Stage 2 pass returns recovery guidance.
    const t2Plain = await callJson('dfmcp_register_tests', { stage: 2, clauses_count: 2 }, auditor);
    assert.equal(t2Plain.ok, true);
    const verifierStage1Fail = roleCfg(cfg, 'verifier', {
      _isolatedGateRunner: async () => ({
        ok: false,
        resultCode: 'TEST_FAILURE',
        stage: 2,
        networkIsolated: true,
        healthReadyMs: 50,
        suites: [
          { stage: 1, passed: false, exitCode: 1, durationMs: 25, timedOut: false, stdout: 'FAILED test_stage_1.py::test_stage_1_not_found' },
          { stage: 2, passed: true, exitCode: 0, durationMs: 30, timedOut: false },
        ],
        containerLogs: '',
        failurePhase: 'suites',
        error: 'Cumulative suite stage-1 failed with exit code 1',
      }),
    });
    const vFail = await callJson('dfmcp_verify', {
      stage: 2,
      commit_sha: c2.commit_sha,
      spec_tests_sha256: t2Plain.spec_tests_sha256,
    }, verifierStage1Fail);
    assert.equal(vFail.ok, false);
    assert.match(vFail.next_action || '', /superseded_tests\.json/);

    // 4. Write valid superseded_tests.json, confirm spec_tests_sha256 changes, and confirm gate receives supersededNodeIdsByStage.
    await callJson('dfmcp_write_file', {
      stage: 2,
      path: 'superseded_tests.json',
      content: JSON.stringify({
        superseded: [{
          stage: 1,
          nodeid: 'test_stage_1.py::test_stage_1_not_found',
          reason: 'Stage 2 specification relaxes Stage 1 rule for this path.',
        }],
      }),
    }, auditor);
    const t2WithSuperseded = await callJson('dfmcp_register_tests', { stage: 2, clauses_count: 2 }, auditor);
    assert.equal(t2WithSuperseded.ok, true);
    assert.notEqual(t2WithSuperseded.spec_tests_sha256, t2Plain.spec_tests_sha256);

    const verifierCapture = roleCfg(cfg, 'verifier', {
      _isolatedGateRunner: async (opts) => {
        capturedSuperseded = opts.supersededNodeIdsByStage;
        return okGateRunner(2)();
      },
    });
    const vPass = await callJson('dfmcp_verify', {
      stage: 2,
      commit_sha: c2.commit_sha,
      spec_tests_sha256: t2WithSuperseded.spec_tests_sha256,
    }, verifierCapture);
    assert.equal(vPass.ok, true);
    assert.deepEqual(capturedSuperseded, { '1': ['test_stage_1.py::test_stage_1_not_found'] });

    const s2 = await callJson('dfmcp_seal', {
      stage: 2,
      commit_sha: c2.commit_sha,
      spec_tests_sha256: t2WithSuperseded.spec_tests_sha256,
    }, verifierCapture);
    assert.equal(s2.ok, true);
    assert.equal(s2.current_state, 'SEALED');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('handoff-routing: initial commit/registration route next_action to Coordinator; post-verification revisions route directly to Verifier', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-handoff-routing-');
  try {
    const cfg = parseConfig(['--run-root', runRoot, '--strict-roles', '--allow-inline-spec'], {});
    const coord = roleCfg(cfg, 'coordinator');
    const builder = roleCfg(cfg, 'builder');
    const auditor = roleCfg(cfg, 'spec-auditor');
    const verifierFail = roleCfg(cfg, 'verifier', {
      _isolatedGateRunner: async () => ({
        ok: false,
        resultCode: 'TEST_FAILURE',
        stage: 1,
        networkIsolated: true,
        healthReadyMs: 40,
        suites: [{ stage: 1, passed: false, exitCode: 1, durationMs: 20, timedOut: false, stdout: 'FAILED test_stage_1.py::test_x' }],
        containerLogs: '',
        failurePhase: 'suites',
        error: 'Suite stage-1 failed with exit code 1',
      }),
    });

    assert.equal((await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\nGET /health -> 200\n' }, coord)).ok, true);

    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy('initial') }, builder);
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, builder);
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Run\n' }, builder);
    const cInit = await callJson('dfmcp_commit', { stage: 1, summary: 'initial commit' }, builder);
    assert.equal(cInit.ok, true);
    assert.match(cInit.next_action || '', /Coordinator/i);
    assert.match(cInit.next_action || '', /do NOT tag the Verifier seat/i);

    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy(1) }, auditor);
    const tInit = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, auditor);
    assert.equal(tInit.ok, true);
    assert.match(tInit.next_action || '', /Coordinator/i);
    assert.match(tInit.next_action || '', /do NOT tag the Verifier seat/i);

    const v1 = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: cInit.commit_sha,
      spec_tests_sha256: tInit.spec_tests_sha256,
    }, verifierFail);
    assert.equal(v1.ok, false);

    // Post-verification fix commit routes directly to Verifier.
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy('fixed') }, builder);
    const cFix = await callJson('dfmcp_commit', { stage: 1, summary: 'fix commit' }, builder);
    assert.equal(cFix.ok, true);
    assert.match(cFix.next_action || '', /directly to the Verifier/i);

    // Post-verification test revision routes directly to Verifier.
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: `${validTestPy(1)}\n# revised\n` }, auditor);
    const tRev = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 2 }, auditor);
    assert.equal(tRev.ok, true);
    assert.match(tRev.next_action || '', /directly to the Verifier/i);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
