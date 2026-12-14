import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STAGE_STATES,
  bindingDigest,
  computeInputBinding,
  createInitialStageState,
} from '../src/stage-state-machine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/dark-factory-mcp.mjs');

function createMcpClient({ env = {}, args = [], framing = 'ndjson' } = {}) {
  const child = spawn(process.execPath, [SERVER_PATH, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  let stdoutBuf = Buffer.alloc(0);
  const pending = new Map();

  function handleIncoming(msg) {
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    }
  }

  child.stdout.on('data', (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    while (stdoutBuf.length > 0) {
      if (framing === 'content-length') {
        const headerEnd = stdoutBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const header = stdoutBuf.subarray(0, headerEnd).toString('ascii');
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        if (!match) break;
        const len = Number(match[1]);
        const bodyStart = headerEnd + 4;
        if (stdoutBuf.length < bodyStart + len) break;
        const body = stdoutBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
        stdoutBuf = stdoutBuf.subarray(bodyStart + len);
        handleIncoming(JSON.parse(body));
      } else {
        const nl = stdoutBuf.indexOf('\n');
        if (nl === -1) break;
        const line = stdoutBuf.subarray(0, nl).toString('utf8').trim();
        stdoutBuf = stdoutBuf.subarray(nl + 1);
        if (!line) continue;
        handleIncoming(JSON.parse(line));
      }
    }
  });

  function writeRaw(obj) {
    const json = JSON.stringify(obj);
    if (framing === 'content-length') {
      const body = Buffer.from(json, 'utf8');
      const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
      child.stdin.write(Buffer.concat([header, body]));
    } else {
      child.stdin.write(`${json}\n`);
    }
  }

  let nextId = 1;
  function request(method, params = {}, timeoutMs = 120_000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (stderr=${stderrBuf})`));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      writeRaw({ jsonrpc: '2.0', id, method, params });
    });
  }

  function notify(method, params = {}) {
    writeRaw({ jsonrpc: '2.0', method, params });
  }

  async function callTool(name, toolArgs = {}, timeoutMs = 120_000) {
    const res = await request('tools/call', { name, arguments: toolArgs }, timeoutMs);
    assert.ok(res.result, `Expected result for ${name}, got ${JSON.stringify(res)}`);
    const payload = JSON.parse(res.result.content[0].text);
    return { raw: res.result, payload };
  }

  async function close() {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
  }

  return { request, notify, callTool, close, getStderr: () => stderrBuf };
}

function writeMinimalService(stageDir, { items = [1, 2], bootMarker = 'MCP_SVC_OK' } = {}) {
  fs.mkdirSync(stageDir, { recursive: true });
  fs.writeFileSync(
    path.join(stageDir, 'Dockerfile'),
    [
      'FROM python:3.12-alpine',
      'WORKDIR /app',
      'COPY server.py ./',
      'ENV PORT=8080',
      'EXPOSE 8080',
      'CMD ["python", "-u", "server.py"]',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(stageDir, 'RUN.md'), '# Run\n`python -u server.py` on `$PORT`\n');
  fs.writeFileSync(
    path.join(stageDir, 'server.py'),
    [
      'import json, os',
      'from http.server import BaseHTTPRequestHandler, HTTPServer',
      'class H(BaseHTTPRequestHandler):',
      '    def do_GET(self):',
      '        if self.path == "/health":',
      '            body = json.dumps({"status": "ok"}).encode()',
      '        elif self.path == "/items":',
      `            body = json.dumps({"items": ${JSON.stringify(items)}}).encode()`,
      '        else:',
      '            self.send_response(404); self.end_headers(); return',
      '        self.send_response(200)',
      '        self.send_header("Content-Type", "application/json")',
      '        self.end_headers()',
      '        self.wfile.write(body)',
      'if __name__ == "__main__":',
      `    print(${JSON.stringify(bootMarker)}, flush=True)`,
      '    port = int(os.environ.get("PORT", "8080"))',
      '    HTTPServer(("0.0.0.0", port), H).serve_forever()',
      '',
    ].join('\n'),
  );
}

function assertNoLeakedGateDockerResources() {
  const containers = execFileSync('docker', ['ps', '-a', '--filter', 'name=df-svc-', '--format', '{{.Names}}'], {
    encoding: 'utf8',
  }).trim();
  const networks = execFileSync('docker', ['network', 'ls', '--filter', 'name=df-gate-', '--format', '{{.Name}}'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(containers, '', `Leaked containers: ${containers}`);
  assert.equal(networks, '', `Leaked networks: ${networks}`);
}

test('dark-factory-mcp supports Content-Length framing and exposes 8 shallow-schema tools', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-cl-'));
  const client = createMcpClient({
    args: ['--run-root', tmpDir],
    framing: 'content-length',
  });
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-cl', version: '1.0.0' },
    });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.equal(init.result.serverInfo.name, 'dark-factory-mcp');
    client.notify('notifications/initialized');

    const list = await client.request('tools/list');
    const tools = list.result.tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        'dfmcp_prepare',
        'dfmcp_write_file',
        'dfmcp_commit',
        'dfmcp_register_tests',
        'dfmcp_verify',
        'dfmcp_seal',
        'dfmcp_status',
        'dfmcp_read_spec',
      ],
    );
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(tool.inputSchema.additionalProperties, false);
      const props = Object.values(tool.inputSchema.properties);
      const maxProps = tool.name === 'dfmcp_verify' ? 4 : 3;
      assert.ok(props.length >= 1 && props.length <= maxProps, `Expected 1..${maxProps} properties for ${tool.name}`);
      for (const prop of props) {
        assert.ok(['integer', 'string', 'boolean', 'number'].includes(prop.type));
      }
    }
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dark-factory-mcp enforces PRECONDITION_FAILED, PROOF_REQUIRED, and completes live prepare->commit->register->verify->seal roundtrip', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-e2e-'));
  const runRoot = path.join(tmpRoot, 'run');
  const specDir = path.join(tmpRoot, 'specs');
  const scaffoldDir = path.join(tmpRoot, 'scaffold');
  fs.mkdirSync(specDir, { recursive: true });
  fs.mkdirSync(scaffoldDir, { recursive: true });
  fs.writeFileSync(path.join(specDir, 'stage-1.md'), '# Stage 1 Spec\nGET /health -> 200\nGET /items -> [1, 2]\n');
  fs.writeFileSync(path.join(scaffoldDir, 'README.md'), '# Scaffold\n');

  const client = createMcpClient({
    env: {
      DF_RUN_ROOT: runRoot,
      DF_SPEC_DIR: specDir,
      DF_SCAFFOLD_DIR: scaffoldDir,
    },
    framing: 'ndjson',
  });

  try {
    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-e2e', version: '1.0.0' },
    });
    client.notify('notifications/initialized');

    // 1. Prepare Stage 1
    const prep = await client.callTool('dfmcp_prepare', { stage: 1 });
    assert.equal(prep.payload.ok, true);
    assert.equal(prep.payload.stage, 1);
    assert.ok(fs.existsSync(path.join(prep.payload.stageDir, 'README.md')));
    assert.ok(fs.existsSync(path.join(prep.payload.auditorDir, 'spec', 'stage-1.md')));

    // 2. Write service in builder worktree and commit
    writeMinimalService(prep.payload.stageDir, { items: [1, 2], bootMarker: 'MCP_ROUNDTRIP_OK' });
    const commitRes = await client.callTool('dfmcp_commit', {
      stage: 1,
      summary: 'Implement stage 1 minimal service',
    });
    assert.equal(commitRes.payload.ok, true);
    assert.equal(commitRes.payload.stage, 1);
    assert.equal(commitRes.payload.branch, 'builder/stage-1');
    assert.match(commitRes.payload.commit_sha, /^[0-9a-f]{40}$/);
    const commitSha = commitRes.payload.commit_sha;

    // 3. Verify BEFORE registering tests must return PRECONDITION_FAILED
    const verifyNoTests = await client.callTool('dfmcp_verify', { stage: 1, commit_sha: commitSha });
    assert.equal(verifyNoTests.payload.ok, false);
    assert.equal(verifyNoTests.payload.code, 'PRECONDITION_FAILED');

    // 4. Register tests rejects invalid clauses_count and files without "def test_"
    const badClauses = await client.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 0 });
    assert.equal(badClauses.payload.ok, false);
    assert.equal(badClauses.payload.code, 'PRECONDITION_FAILED');

    const auditorChecks = path.join(prep.payload.auditorDir, 'checks');
    fs.writeFileSync(path.join(auditorChecks, 'test_empty.py'), '# no test functions here\nX = 1\n');
    const noDefTest = await client.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 1 });
    assert.equal(noDefTest.payload.ok, false);
    assert.equal(noDefTest.payload.code, 'PRECONDITION_FAILED');
    fs.rmSync(path.join(auditorChecks, 'test_empty.py'));

    // Async pytest tests must be rejected immediately (pytest-asyncio is not installed in runner).
    fs.writeFileSync(
      path.join(auditorChecks, 'test_async_bad.py'),
      'import pytest\n@pytest.mark.asyncio\nasync def test_bad():\n    assert True\n',
    );
    const asyncBad = await client.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 1 });
    assert.equal(asyncBad.payload.ok, false);
    assert.equal(asyncBad.payload.code, 'PRECONDITION_FAILED');
    assert.match(asyncBad.payload.error, /pytest-asyncio/);
    fs.rmSync(path.join(auditorChecks, 'test_async_bad.py'));

    // Thin/placeholder test suites (<2 tests, <3 asserts, or missing BASE_URL) must be rejected (XP anti-blindness guard).
    fs.writeFileSync(
      path.join(auditorChecks, 'test_thin.py'),
      'def test_only_one():\n    assert True\n',
    );
    const thinBad = await client.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 1 });
    assert.equal(thinBad.payload.ok, false);
    assert.equal(thinBad.payload.code, 'PRECONDITION_FAILED');
    assert.match(thinBad.payload.error, /too thin/);
    fs.rmSync(path.join(auditorChecks, 'test_thin.py'));

    // pytest.skip(...) inside tests must be rejected so UI/runtime errors cannot become false passes.
    fs.writeFileSync(
      path.join(auditorChecks, 'test_skip_bad.py'),
      'import os, pytest, httpx\nBASE_URL = os.environ["BASE_URL"]\ndef test_a():\n    try:\n        assert 1 == 1\n        assert 2 == 2\n    except Exception:\n        pytest.skip("swallowed")\ndef test_b():\n    assert True\n',
    );
    const skipBad = await client.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 1 });
    assert.equal(skipBad.payload.ok, false);
    assert.equal(skipBad.payload.code, 'PRECONDITION_FAILED');
    assert.match(skipBad.payload.error, /pytest\.skip/);
    fs.rmSync(path.join(auditorChecks, 'test_skip_bad.py'));

    // Calling Playwright expect(...) without importing expect must be rejected at registration time.
    fs.writeFileSync(
      path.join(auditorChecks, 'test_expect_bad.py'),
      'import os\nfrom playwright.sync_api import sync_playwright\nBASE_URL = os.environ["BASE_URL"]\ndef test_a():\n    expect(None)\n    assert True\n    assert True\ndef test_b():\n    assert True\n',
    );
    const expectBad = await client.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 1 });
    assert.equal(expectBad.payload.ok, false);
    assert.equal(expectBad.payload.code, 'PRECONDITION_FAILED');
    assert.match(expectBad.payload.error, /without importing expect/);
    fs.rmSync(path.join(auditorChecks, 'test_expect_bad.py'));

    // 5. Register a failing test, run verify -> fails with <=25-line distilled logs -> seal must return PROOF_REQUIRED
    fs.writeFileSync(
      path.join(auditorChecks, 'test_stage1.py'),
      [
        'import httpx',
        'def test_health_ok(base_url):',
        '    r = httpx.get(f"{base_url}/health", timeout=2.0)',
        '    assert r.status_code == 200',
        '    assert r.json() == {"status": "ok"}',
        'def test_items_mismatch(base_url):',
        '    r = httpx.get(f"{base_url}/items", timeout=2.0)',
        '    assert r.json()["items"] == [999]',
        '',
      ].join('\n'),
    );
    const regFail = await client.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 });
    assert.equal(regFail.payload.ok, true);
    assert.deepEqual(regFail.payload.test_files, ['test_stage1.py']);
    assert.match(regFail.payload.spec_tests_sha256, /^[0-9a-f]{64}$/);

    const verifyFail = await client.callTool('dfmcp_verify', {
      stage: 1,
      commit_sha: commitSha,
      spec_tests_sha256: regFail.payload.spec_tests_sha256,
    });
    assert.equal(verifyFail.payload.ok, false);
    assert.equal(verifyFail.payload.failure_phase, 'suites');
    assert.ok(verifyFail.payload.distilled_logs.length > 0);
    const failLogLines = verifyFail.payload.distilled_logs.split('\n').filter((l) => l.trim().length > 0);
    assert.ok(failLogLines.length <= 25, `Expected <=25 distilled lines, got ${failLogLines.length}`);

    // Re-verifying the exact same failing (commit_sha, spec_tests_sha256) must return instant ALREADY_FAILED.
    const verifyRepeat = await client.callTool('dfmcp_verify', {
      stage: 1,
      commit_sha: commitSha,
      spec_tests_sha256: regFail.payload.spec_tests_sha256,
    });
    assert.equal(verifyRepeat.payload.ok, false);
    assert.equal(verifyRepeat.payload.code, 'ALREADY_FAILED');

    const sealAfterFail = await client.callTool('dfmcp_seal', {
      stage: 1,
      commit_sha: commitSha,
      spec_tests_sha256: regFail.payload.spec_tests_sha256,
    });
    assert.equal(sealAfterFail.payload.ok, false);
    assert.equal(sealAfterFail.payload.code, 'PROOF_REQUIRED');

    // 6. Register passing tests -> deterministic SHA-256
    fs.writeFileSync(
      path.join(auditorChecks, 'test_stage1.py'),
      [
        'import httpx',
        'def test_health(base_url):',
        '    r = httpx.get(f"{base_url}/health", timeout=2.0)',
        '    assert r.status_code == 200',
        '    assert r.json() == {"status": "ok"}',
        'def test_items(base_url):',
        '    r = httpx.get(f"{base_url}/items", timeout=2.0)',
        '    assert r.status_code == 200',
        '    assert r.json() == {"items": [1, 2]}',
        '',
      ].join('\n'),
    );
    const regPass1 = await client.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 });
    const regPass2 = await client.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 });
    assert.equal(regPass1.payload.ok, true);
    assert.equal(regPass1.payload.spec_tests_sha256, regPass2.payload.spec_tests_sha256);
    assert.notEqual(regPass1.payload.spec_tests_sha256, regFail.payload.spec_tests_sha256);
    const passSha256 = regPass1.payload.spec_tests_sha256;

    // Break working tree without committing to prove verify checks out exact frozen commit_sha.
    fs.writeFileSync(path.join(prep.payload.stageDir, 'server.py'), 'raise SyntaxError("uncommitted breakage")\n');

    // 7. Verify frozen commit_sha -> passes!
    const verifyPass = await client.callTool('dfmcp_verify', { stage: 1, commit_sha: commitSha });
    assert.equal(verifyPass.payload.ok, true, `Expected verify pass, got ${JSON.stringify(verifyPass.payload)}`);
    assert.equal(verifyPass.payload.network_isolated, true);
    assert.equal(verifyPass.payload.suites.length, 1);
    assert.equal(verifyPass.payload.suites[0].passed, true);

    // 8. Seal with mismatched spec_tests_sha256 or mismatched commit_sha must return PROOF_REQUIRED
    const sealBadHash = await client.callTool('dfmcp_seal', {
      stage: 1,
      commit_sha: commitSha,
      spec_tests_sha256: regFail.payload.spec_tests_sha256,
    });
    assert.equal(sealBadHash.payload.ok, false);
    assert.equal(sealBadHash.payload.code, 'PROOF_REQUIRED');

    const sealBadCommit = await client.callTool('dfmcp_seal', {
      stage: 1,
      commit_sha: prep.payload.baseCommitSha,
      spec_tests_sha256: passSha256,
    });
    assert.equal(sealBadCommit.payload.ok, false);
    assert.equal(sealBadCommit.payload.code, 'PROOF_REQUIRED');

    // 9a. Sealing while worktree has unsaved edits must fail with DIRTY_WORKTREE without losing work.
    const sealDirty = await client.callTool('dfmcp_seal', {
      stage: 1,
      commit_sha: commitSha,
      spec_tests_sha256: passSha256,
    });
    assert.equal(sealDirty.payload.ok, false);
    assert.equal(sealDirty.payload.code, 'DIRTY_WORKTREE');
    assert.match(fs.readFileSync(path.join(prep.payload.stageDir, 'server.py'), 'utf8'), /uncommitted breakage/);

    // Discard synthetic uncommitted edit, then seal exact verified (commit_sha, spec_tests_sha256) pair -> succeeds!
    execFileSync('git', ['-C', prep.payload.builderWorktreeDir, 'checkout', '--', 'stage-1/server.py']);
    const sealOk = await client.callTool('dfmcp_seal', {
      stage: 1,
      commit_sha: commitSha,
      spec_tests_sha256: passSha256,
    });
    assert.equal(sealOk.payload.ok, true);
    assert.equal(sealOk.payload.stage, 1);
    assert.equal(sealOk.payload.candidate_commit_sha, commitSha);
    assert.equal(sealOk.payload.tag, 'stage-1-green');
    assert.match(sealOk.payload.main_commit_sha, /^[0-9a-f]{40}$/);

    // Verify MEMORY.md updated atomically and result/stage-1 exists on main
    const memoryPath = path.join(runRoot, 'scratch', 'MEMORY.md');
    assert.ok(fs.existsSync(memoryPath));
    const memoryText = fs.readFileSync(memoryPath, 'utf8');
    assert.match(memoryText, /Stage 1/);
    assert.match(memoryText, new RegExp(sealOk.payload.tag));
    assert.ok(fs.existsSync(path.join(runRoot, 'result', 'stage-1', 'server.py')));

    // Verify zero leaked Docker containers or networks
    assertNoLeakedGateDockerResources();
  } finally {
    await client.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('dfmcp_verify caches ok=true verdicts, dfmcp_seal is idempotent, and Stage 4 seal next_action never mentions Stage 5', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-idemp-'));
  const runRoot = path.join(tmpRoot, 'run');
  const client = createMcpClient({ env: { DF_RUN_ROOT: runRoot } });

  try {
    await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'idemp-test', version: '1.0.0' } });
    client.notify('notifications/initialized');

    const resultDir = path.join(runRoot, 'result');
    const scratchDir = path.join(runRoot, 'scratch');
    fs.mkdirSync(resultDir, { recursive: true });
    fs.mkdirSync(scratchDir, { recursive: true });

    // Bootstrap result repo with valid stage-1..4 and a clean builder/stage-4 candidate commit.
    execFileSync('git', ['-C', resultDir, 'init', '-b', 'main']);
    execFileSync('git', ['-C', resultDir, 'config', 'user.name', 'dark-factory']);
    execFileSync('git', ['-C', resultDir, 'config', 'user.email', 'factory@dark-factory.local']);
    execFileSync('git', ['-C', resultDir, 'config', 'commit.gpgsign', 'false']);
    for (const s of [1, 2, 3, 4]) {
      const sDir = path.join(resultDir, `stage-${s}`);
      fs.mkdirSync(sDir, { recursive: true });
      fs.writeFileSync(path.join(sDir, 'Dockerfile'), 'FROM python:3.12-alpine\nWORKDIR /app\nCOPY . .\nCMD ["python","-u","server.py"]\n');
      fs.writeFileSync(path.join(sDir, 'RUN.md'), '# Run\n`python -u server.py` on `$PORT`\n');
      fs.writeFileSync(path.join(sDir, 'server.py'), 'import os\nPORT=8080\n# /health\n');
    }
    execFileSync('git', ['-C', resultDir, 'add', '--all']);
    execFileSync('git', ['-C', resultDir, 'commit', '-m', 'base']);

    execFileSync('git', ['-C', resultDir, 'checkout', '-b', 'builder/stage-4']);
    fs.writeFileSync(path.join(resultDir, 'stage-4', 'server.py'), 'import os\nPORT=int(os.environ.get("PORT",8080))\n# /health v2\n');
    execFileSync('git', ['-C', resultDir, 'add', '--all', '--', 'stage-4']);
    execFileSync('git', ['-C', resultDir, 'commit', '-m', 'candidate stage 4']);
    const candSha = execFileSync('git', ['-C', resultDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', resultDir, 'checkout', 'main']);

    const baseMainSha = execFileSync('git', ['-C', resultDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const { createHash } = await import('node:crypto');
    const hashSinglePy = (fileName, filePath) => {
      const h = createHash('sha256');
      h.update(`${fileName}\0`);
      h.update(fs.readFileSync(filePath));
      h.update('\0');
      return h.digest('hex');
    };

    const cumulDigests = {};
    for (const s of [1, 2, 3]) {
      const sChecks = path.join(scratchDir, 'checks', `stage-${s}`);
      fs.mkdirSync(sChecks, { recursive: true });
      const pyPath = path.join(sChecks, `test_stage_${s}.py`);
      fs.writeFileSync(pyPath, `import os\ndef test_s${s}_a():\n    assert os.environ.get("BASE_URL")\ndef test_s${s}_b():\n    assert True\n`);
      cumulDigests[String(s)] = hashSinglePy(`test_stage_${s}.py`, pyPath);
      execFileSync('git', ['-C', resultDir, 'tag', `stage-${s}-green`, 'HEAD']);
    }

    const stageChecksDir = path.join(scratchDir, 'checks', 'stage-4');
    fs.mkdirSync(stageChecksDir, { recursive: true });
    const py4Path = path.join(stageChecksDir, 'test_stage_4.py');
    fs.writeFileSync(py4Path, 'import os\ndef test_a():\n    assert os.environ.get("BASE_URL")\ndef test_b():\n    assert 1 == 1 and 2 == 2\n');
    const specSha = hashSinglePy('test_stage_4.py', py4Path);
    cumulDigests['4'] = specSha;

    const binding = computeInputBinding({
      runId: 'run',
      stage: 4,
      generation: 1,
      specSha256: null,
      candidateCommitSha: candSha,
      baseCommitSha: baseMainSha,
      cumulativeTestDigests: cumulDigests,
      verificationMode: 'internal',
      challengeTrack: null,
      harnessIdentity: 'internal-offline-gate',
      harnessVersion: '2',
    });
    const bDigest = bindingDigest(binding);
    const v2State = {
      ...createInitialStageState({
        runId: 'run',
        stage: 4,
        generation: 1,
        baseCommitSha: baseMainSha,
      }),
      current_state: STAGE_STATES.VERIFIED,
      candidate_commit_sha: candSha,
      clauses_count: 2,
      test_files: ['test_stage_4.py'],
      spec_tests_sha256: specSha,
      cumulative_test_digests: cumulDigests,
      valid_proof: {
        attempt_id: 'att-4-cached',
        binding_digest: bDigest,
        input_binding: binding,
        verified_at: new Date().toISOString(),
        commit_sha: candSha,
        spec_tests_sha256: specSha,
        cumulative_test_digests: cumulDigests,
        verification_mode: 'internal',
        challenge_track: null,
        harness_identity: 'internal-offline-gate',
        harness_version: '2',
      },
      verifications: {
        [`${candSha}::${specSha}`]: {
          ok: true,
          stage: 4,
          attempt_id: 'att-4-cached',
          commit_sha: candSha,
          spec_tests_sha256: specSha,
          binding_digest: bDigest,
          result_code: 'PASS',
          verified_at: new Date().toISOString(),
          network_isolated: true,
          health_ready_ms: 100,
          failure_phase: null,
          suites: [{ stage: 4, passed: true, exit_code: 0, duration_ms: 10 }],
          official_harness: null,
          distilled_logs: '',
        },
      },
    };
    fs.writeFileSync(path.join(scratchDir, 'stage-4-state.json'), JSON.stringify(v2State, null, 2));

    // Cached ok:true verify returns cached=true immediately.
    const cachedVerify = await client.callTool('dfmcp_verify', { stage: 4, commit_sha: candSha });
    assert.equal(cachedVerify.payload.ok, true);
    assert.equal(cachedVerify.payload.cached, true);

    // First seal succeeds and never tells Coordinator to start Stage 5.
    const seal1 = await client.callTool('dfmcp_seal', { stage: 4, commit_sha: candSha, spec_tests_sha256: specSha });
    assert.equal(seal1.payload.ok, true);
    assert.equal(seal1.payload.tag, 'stage-4-green');
    assert.doesNotMatch(seal1.payload.next_action, /Stage 5/);
    assert.match(seal1.payload.next_action, /all stages are complete/);

    // Second verify & seal are cleanly idempotent and do not duplicate MEMORY.md.
    const verifyAfterSeal = await client.callTool('dfmcp_verify', { stage: 4, commit_sha: candSha });
    assert.equal(verifyAfterSeal.payload.ok, true);
    assert.equal(verifyAfterSeal.payload.already_sealed, true);

    const seal2 = await client.callTool('dfmcp_seal', { stage: 4, commit_sha: candSha, spec_tests_sha256: specSha });
    assert.equal(seal2.payload.ok, true);
    assert.equal(seal2.payload.already_sealed, true);
    assert.equal(seal2.payload.main_commit_sha, seal1.payload.main_commit_sha);

    const memLines = fs.readFileSync(path.join(scratchDir, 'MEMORY.md'), 'utf8').trim().split('\n').filter((l) => l.includes('Stage 4') && l.includes('stage-4-green'));
    assert.equal(memLines.length, 1);
  } finally {
    await client.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('dark-factory-mcp scopes exposed tools and enforces ROLE_FORBIDDEN when DF_SEAT_ROLE is set', async () => {
  const cases = [
    { role: 'coordinator', expected: ['dfmcp_prepare', 'dfmcp_status', 'dfmcp_read_spec'], forbidden: 'dfmcp_write_file' },
    { role: 'builder', expected: ['dfmcp_write_file', 'dfmcp_commit', 'dfmcp_status', 'dfmcp_read_spec'], forbidden: 'dfmcp_prepare' },
    { role: 'spec-auditor', expected: ['dfmcp_write_file', 'dfmcp_register_tests', 'dfmcp_status', 'dfmcp_read_spec'], forbidden: 'dfmcp_verify' },
    { role: 'verifier', expected: ['dfmcp_verify', 'dfmcp_seal', 'dfmcp_status', 'dfmcp_read_spec'], forbidden: 'dfmcp_write_file' },
  ];

  for (const { role, expected, forbidden } of cases) {
    const client = createMcpClient({ env: { DF_SEAT_ROLE: role } });
    try {
      await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'role-test', version: '1.0' } });
      const listed = await client.request('tools/list', {});
      const names = listed.result.tools.map((t) => t.name);
      assert.deepEqual(names, expected, `Unexpected tool list for role=${role}`);

      const denied = await client.callTool(forbidden, { stage: 1 });
      assert.equal(denied.raw.isError, true);
      assert.equal(denied.payload.ok, false);
      assert.equal(denied.payload.code, 'ROLE_FORBIDDEN');
      assert.equal(denied.payload.role, role);
    } finally {
      await client.close();
    }
  }
});


test('dfmcp_write_file writes atomically inside role-scoped stage directories and rejects path escapes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-write-'));
  const runRoot = path.join(tmpRoot, 'run');

  const coord = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'coordinator' } });
  const builder = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'builder' } });
  const auditor = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'spec-auditor' } });

  try {
    for (const c of [coord, builder, auditor]) {
      await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'write-test', version: '1.0.0' } });
      c.notify('notifications/initialized');
    }

    // Builder writing before dfmcp_prepare must return PRECONDITION_FAILED.
    const beforePrep = await builder.callTool('dfmcp_write_file', {
      stage: 1,
      path: 'Dockerfile',
      content: 'FROM python:3.12-alpine\n',
    });
    assert.equal(beforePrep.payload.ok, false);
    assert.equal(beforePrep.payload.code, 'PRECONDITION_FAILED');

    // Coordinator calling dfmcp_prepare without --spec-dir and without spec_text must return PRECONDITION_FAILED
    // before creating worktrees, then succeed once spec_text is supplied.
    const missingSpec = await coord.callTool('dfmcp_prepare', { stage: 1 });
    assert.equal(missingSpec.payload.ok, false);
    assert.equal(missingSpec.payload.code, 'PRECONDITION_FAILED');
    assert.match(missingSpec.payload.error, /spec_text/);
    assert.equal(fs.existsSync(path.join(runRoot, 'scratch', 'worktrees', 'stage-1-builder')), false);

    // Coordinator prepares Stage 1 with inline spec_text.
    const prep = await coord.callTool('dfmcp_prepare', {
      stage: 1,
      spec_text: '# Stage 1 Test Spec\nGET /health -> 200 {"status":"ok"}\n',
    });
    assert.equal(prep.payload.ok, true);
    assert.ok(fs.existsSync(prep.payload.builderSpecPath));

    // Builder writes files directly and with redundant stage-1/ prefix.
    const w1 = await builder.callTool('dfmcp_write_file', {
      stage: 1,
      path: 'Dockerfile',
      content: 'FROM python:3.12-alpine\nWORKDIR /app\nCOPY . .\nENV PORT=8080\nCMD ["python", "-u", "server.py"]\n',
    });
    assert.equal(w1.payload.ok, true);
    assert.equal(w1.payload.path, 'Dockerfile');
    assert.ok(w1.payload.bytes > 0);
    assert.equal(
      fs.readFileSync(path.join(prep.payload.stageDir, 'Dockerfile'), 'utf8'),
      'FROM python:3.12-alpine\nWORKDIR /app\nCOPY . .\nENV PORT=8080\nCMD ["python", "-u", "server.py"]\n',
    );

    const w2 = await builder.callTool('dfmcp_write_file', {
      stage: 1,
      path: 'stage-1/sub/helper.py',
      content: 'VALUE = 42\n',
    });
    assert.equal(w2.payload.ok, true);
    assert.equal(w2.payload.path, 'sub/helper.py');
    assert.equal(fs.readFileSync(path.join(prep.payload.stageDir, 'sub', 'helper.py'), 'utf8'), 'VALUE = 42\n');

    // Builder must be blocked from path traversal, absolute paths, .git, and fabricated stage-1-spec.md.
    for (const badPath of ['../escape.txt', '/tmp/abs.txt', '.git/config', 'stage-1-spec.md']) {
      const bad = await builder.callTool('dfmcp_write_file', {
        stage: 1,
        path: badPath,
        content: 'nope\n',
      });
      assert.equal(bad.payload.ok, false, `Expected INVALID_PATH for ${badPath}`);
      assert.equal(bad.payload.code, 'INVALID_PATH');
    }

    // Spec-Auditor writes into auditor/stage-1/checks/ (stripping optional checks/ prefix).
    const aw = await auditor.callTool('dfmcp_write_file', {
      stage: 1,
      path: 'checks/test_stage_1.py',
      content: 'import os, httpx\ndef test_a():\n    assert os.environ.get("BASE_URL") is not None\ndef test_b():\n    assert True and True\n',
    });
    assert.equal(aw.payload.ok, true);
    assert.equal(aw.payload.path, 'test_stage_1.py');
    assert.ok(fs.existsSync(path.join(prep.payload.auditorDir, 'checks', 'test_stage_1.py')));
  } finally {
    await Promise.all([coord.close(), builder.close(), auditor.close()]);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('dfmcp_prepare inline spec_text overrides --spec-dir and dfmcp_register_tests rejects Python syntax errors', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-inline-spec-'));
  const runRoot = path.join(tmpRoot, 'run');
  const staleSpecDir = path.join(tmpRoot, 'stale-spec');
  fs.mkdirSync(staleSpecDir, { recursive: true });
  fs.writeFileSync(path.join(staleSpecDir, 'stage-1.md'), '# STALE OTHER PROJECT SPEC\n');

  const coord = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SPEC_DIR: staleSpecDir, DF_ALLOW_INLINE_SPEC: '1', DF_SEAT_ROLE: 'coordinator' } });
  const auditor = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SPEC_DIR: staleSpecDir, DF_ALLOW_INLINE_SPEC: '1', DF_SEAT_ROLE: 'spec-auditor' } });

  try {
    for (const c of [coord, auditor]) {
      await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'inline-spec-test', version: '1.0.0' } });
      c.notify('notifications/initialized');
    }

    const prep = await coord.callTool('dfmcp_prepare', {
      stage: 1,
      spec_text: '# User Task Spec\nGET /health -> 200 {"status":"ok"}\n',
    });
    assert.equal(prep.payload.ok, true);
    assert.equal(prep.payload.specSource, 'inline');
    assert.match(prep.payload.specText, /User Task Spec/);
    assert.match(fs.readFileSync(prep.payload.builderSpecPath, 'utf8'), /User Task Spec/);
    assert.match(fs.readFileSync(path.join(prep.payload.auditorDir, 'spec', 'stage-1.md'), 'utf8'), /User Task Spec/);

    // Python syntax error (e.g. // comment) must be caught deterministically by dfmcp_register_tests.
    await auditor.callTool('dfmcp_write_file', {
      stage: 1,
      path: 'test_stage_1.py',
      content: [
        'import os, httpx',
        '// invalid JS comment in Python',
        'def test_a():',
        '    assert os.environ.get("BASE_URL") is not None',
        'def test_b():',
        '    assert True',
        '    assert 1 == 1',
      ].join('\n'),
    });
    const syntaxFail = await auditor.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 });
    assert.equal(syntaxFail.payload.ok, false);
    assert.equal(syntaxFail.payload.code, 'PRECONDITION_FAILED');
    assert.match(syntaxFail.payload.error, /Python syntax error/);
  } finally {
    await Promise.all([coord.close(), auditor.close()]);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('re-calling dfmcp_prepare resumes unfinished workspace idempotently and rejects SPEC_CONFLICT', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mcp-prep-idemp-'));
  const runRoot = path.join(tmpRoot, 'run');
  const coord = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'coordinator' } });
  const builder = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'builder' } });
  const auditor = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'spec-auditor' } });

  try {
    for (const c of [coord, builder, auditor]) {
      await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'prep-idemp', version: '1.0.0' } });
      c.notify('notifications/initialized');
    }

    const spec = '# Stage 1 Idempotent Spec\nGET /health -> 200\n';
    const prep1 = await coord.callTool('dfmcp_prepare', { stage: 1, spec_text: spec });
    assert.equal(prep1.payload.ok, true);
    assert.equal(prep1.payload.resumed, false);

    // Builder writes WIP file and Auditor writes + registers tests.
    await builder.callTool('dfmcp_write_file', {
      stage: 1,
      path: 'wip.py',
      content: 'WIP = True\n',
    });
    await auditor.callTool('dfmcp_write_file', {
      stage: 1,
      path: 'test_stage_1.py',
      content: 'import os\ndef test_a():\n    assert os.environ.get("BASE_URL") is not None\n    assert True\ndef test_b():\n    assert 1 == 1 and 2 == 2\n',
    });
    const reg = await auditor.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 });
    assert.equal(reg.payload.ok, true);

    // Re-calling dfmcp_prepare with same spec resumes without deleting Builder WIP or Auditor tests.
    const prep2 = await coord.callTool('dfmcp_prepare', { stage: 1, spec_text: spec });
    assert.equal(prep2.payload.ok, true);
    assert.equal(prep2.payload.resumed, true);
    assert.equal(fs.readFileSync(path.join(prep1.payload.stageDir, 'wip.py'), 'utf8'), 'WIP = True\n');
    const state = JSON.parse(fs.readFileSync(path.join(runRoot, 'scratch', 'stage-1-state.json'), 'utf8'));
    assert.equal(state.spec_tests_sha256, reg.payload.spec_tests_sha256);

    // Conflicting specification MUST return SPEC_CONFLICT and preserve workspace.
    const conflict = await coord.callTool('dfmcp_prepare', { stage: 1, spec_text: '# Completely Different Spec\n' });
    assert.equal(conflict.payload.ok, false);
    assert.equal(conflict.payload.code, 'SPEC_CONFLICT');
    assert.equal(fs.readFileSync(path.join(prep1.payload.stageDir, 'wip.py'), 'utf8'), 'WIP = True\n');
  } finally {
    await Promise.all([coord.close(), builder.close(), auditor.close()]);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
