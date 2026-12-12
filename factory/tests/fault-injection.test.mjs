import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectRunMetrics } from '../src/metrics-collector.mjs';
import { appendEvent, replayEventLog } from '../src/event-log.mjs';
import { runReplayCli } from '../src/event-replay.mjs';
import { initRunDirectories, prepareStageWorkspace } from '../src/stage-workspace.mjs';
import { handleToolCall, parseConfig } from '../src/dark-factory-mcp.mjs';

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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/dark-factory-mcp.mjs');

function createMcpClient({ env = {}, args = [] } = {}) {
  const child = spawn(process.execPath, [SERVER_PATH, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuf = Buffer.alloc(0);
  let stderrBuf = '';
  const pending = new Map();

  child.stderr.on('data', (c) => { stderrBuf += c.toString('utf8'); });
  child.stdout.on('data', (c) => {
    stdoutBuf = Buffer.concat([stdoutBuf, c]);
    while (true) {
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) break;
      const line = stdoutBuf.subarray(0, nl).toString('utf8').trim();
      stdoutBuf = stdoutBuf.subarray(nl + 1);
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
  async function init() {
    const id = nextId++;
    const p = new Promise((res) => pending.set(id, res));
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fi-test', version: '1.0' } },
    }) + '\n');
    await p;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
  }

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
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function callTool(name, toolArgs = {}, timeoutMs = 120_000) {
    const res = await request('tools/call', { name, arguments: toolArgs }, timeoutMs);
    assert.ok(res.result, `Expected result for ${name}: ${JSON.stringify(res)}`);
    return { raw: res.result, payload: JSON.parse(res.result.content[0].text) };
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

  return { init, request, callTool, close };
}

function makeTempRun() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-fi-'));
  return { tmpDir, runRoot: path.join(tmpDir, 'run') };
}

async function seedServiceFiles(builder, stage, { version = 1, sleepHealthSec = 0 } = {}) {
  await builder.callTool('dfmcp_write_file', {
    stage,
    path: 'Dockerfile',
    content: 'FROM python:3.12-alpine\nWORKDIR /app\nCOPY . .\nENV PORT=8080\nEXPOSE 8080\nCMD ["python", "-u", "server.py"]\n',
  });
  await builder.callTool('dfmcp_write_file', {
    stage,
    path: 'RUN.md',
    content: `# Stage ${stage}\nRun python -u server.py on $PORT\n`,
  });
  await builder.callTool('dfmcp_write_file', {
    stage,
    path: 'server.py',
    content: [
      'import json, os, time',
      'from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer',
      sleepHealthSec > 0 ? `time.sleep(${sleepHealthSec})` : '# immediate boot',
      'class H(BaseHTTPRequestHandler):',
      '    def log_message(self, *args): pass',
      '    def do_GET(self):',
      '        if self.path == "/health":',
      `            body = json.dumps({"status": "ok", "version": ${version}}).encode()`,
      '        elif self.path == "/info":',
      `            body = json.dumps({"stage": ${stage}, "version": ${version}}).encode()`,
      '        else:',
      '            self.send_response(404); self.end_headers(); return',
      '        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)',
      'port = int(os.environ.get("PORT", "8080"))',
      'ThreadingHTTPServer(("0.0.0.0", port), H).serve_forever()',
      '',
    ].join('\n'),
  });
}

async function seedSuiteFiles(auditor, stage, { extraSleepSec = 0, version = 1, failTest = false } = {}) {
  await auditor.callTool('dfmcp_write_file', {
    stage,
    path: `test_stage_${stage}.py`,
    content: [
      'import os, time, httpx',
      'BASE = os.environ["BASE_URL"]',
      `def test_s${stage}_health():`,
      extraSleepSec > 0 ? `    time.sleep(${extraSleepSec})` : '    pass',
      '    r = httpx.get(f"{BASE}/health", timeout=2.0)',
      '    assert r.status_code == 200',
      '    assert r.json().get("status") == "ok"',
      `def test_s${stage}_info():`,
      '    r = httpx.get(f"{BASE}/info", timeout=2.0)',
      '    assert r.status_code == 200',
      failTest ? '    assert False, "intentional failure"' : `    assert r.json().get("version") >= ${version}`,
      '',
    ].join('\n'),
  });
}

test('scenarios 1-5 & 15-16 & 20: prepare idempotency, SPEC_CONFLICT, commit/tests either order, concurrency, RBAC fail-closed, UTF-8 pagination, stage ordering', async () => {
  const { tmpDir, runRoot } = makeTempRun();
  const coord = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'coordinator' } });
  const builder = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'builder' } });
  const auditor = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'spec-auditor' } });
  const verifier = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'verifier' } });
  const unknown = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'rogue-seat' } });
  const strictUnset = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_STRICT_ROLES: '1' } });

  try {
    await Promise.all([coord.init(), builder.init(), auditor.init(), verifier.init(), unknown.init(), strictUnset.init()]);

    // Scenario 15: unauthorized roles fail closed (including unknown role and strict unset role)
    assert.deepEqual((await unknown.request('tools/list')).result.tools, []);
    assert.deepEqual((await strictUnset.request('tools/list')).result.tools, []);
    const rogDenied = await unknown.callTool('dfmcp_status', {});
    assert.equal(rogDenied.payload.code, 'ROLE_FORBIDDEN');
    const strictDenied = await strictUnset.callTool('dfmcp_prepare', { stage: 1, spec_text: 'x' });
    assert.equal(strictDenied.payload.code, 'ROLE_FORBIDDEN');
    assert.equal((await verifier.callTool('dfmcp_commit', { stage: 1, summary: 'x' })).payload.code, 'ROLE_FORBIDDEN');
    assert.equal((await builder.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 1 })).payload.code, 'ROLE_FORBIDDEN');

    // Scenario 20: stage ordering cannot be bypassed
    const earlyPrep = await coord.callTool('dfmcp_prepare', { stage: 2, spec_text: '# Stage 2 early\n' });
    assert.equal(earlyPrep.payload.ok, false);
    assert.equal(earlyPrep.payload.code, 'PRECONDITION_FAILED');
    const earlyVerify = await verifier.callTool('dfmcp_verify', { stage: 2, commit_sha: '0000000' });
    assert.equal(earlyVerify.payload.ok, false);
    assert.equal(earlyVerify.payload.code, 'PRECONDITION_FAILED');

    // Scenario 16: long multi-byte UTF-8 spec preserved & paginated accurately
    const repeatedParagraph = 'Spec 🚀 ČĆŽŠĐ αβγ 日本語 GET /health -> 200 {"status":"ok"}\n';
    const longUtf8Spec = `# Stage 1 Long Spec\n${repeatedParagraph.repeat(400)}`; // > 20k chars, multi-byte
    const prep1 = await coord.callTool('dfmcp_prepare', { stage: 1, spec_text: longUtf8Spec });
    assert.equal(prep1.payload.ok, true);
    const expectedSpecSha = crypto.createHash('sha256').update(longUtf8Spec, 'utf8').digest('hex');
    assert.equal(prep1.payload.spec_sha256, expectedSpecSha);

    let offset = 0;
    let reconstructed = '';
    let pages = 0;
    while (true) {
      const page = await builder.callTool('dfmcp_read_spec', { stage: 1, offset, limit: 3500 });
      assert.equal(page.payload.ok, true);
      assert.equal(page.payload.spec_sha256, expectedSpecSha);
      reconstructed += page.payload.content;
      pages += 1;
      if (!page.payload.has_more) break;
      offset = page.payload.next_offset;
    }
    assert.ok(pages >= 5);
    assert.equal(reconstructed, longUtf8Spec);

    // Scenario 1 & 2: repeated prepare resumes without destroying WIP; conflicting spec -> SPEC_CONFLICT
    await seedServiceFiles(builder, 1);
    const prepAgain = await coord.callTool('dfmcp_prepare', { stage: 1, spec_text: longUtf8Spec });
    assert.equal(prepAgain.payload.ok, true);
    assert.equal(prepAgain.payload.resumed, true);
    assert.ok(fs.existsSync(path.join(prep1.payload.stageDir, 'server.py')));

    const conflict = await coord.callTool('dfmcp_prepare', { stage: 1, spec_text: '# Other Spec\n' });
    assert.equal(conflict.payload.ok, false);
    assert.equal(conflict.payload.code, 'SPEC_CONFLICT');

    // Scenario 5 & 3/4: concurrent dfmcp_commit + dfmcp_register_tests in two independent processes
    await seedSuiteFiles(auditor, 1);
    const [cRes, tRes] = await Promise.all([
      builder.callTool('dfmcp_commit', { stage: 1, summary: 'Concurrent commit s1' }),
      auditor.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 }),
    ]);
    assert.equal(cRes.payload.ok, true);
    assert.equal(tRes.payload.ok, true);

    const status = await coord.callTool('dfmcp_status', { stage: 1 });
    assert.equal(status.payload.current_state, 'READY');
    assert.equal(status.payload.readiness.candidate_ready, true);
    assert.equal(status.payload.readiness.tests_ready, true);
    // Builder status must NOT expose raw test filenames.
    const builderStatus = await builder.callTool('dfmcp_status', { stage: 1 });
    assert.equal(builderStatus.payload.artifacts.test_files, undefined);
  } finally {
    await Promise.all([coord.close(), builder.close(), auditor.close(), verifier.close(), unknown.close(), strictUnset.close()]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scenarios 4, 6, 7, 8, 9, 11, 13, 14, 17: tests-before-commit, duplicate/stale mid-verify commits & tests rejected from sealing, restart recovery, interrupted seal recovery', async () => {
  const { tmpDir, runRoot } = makeTempRun();
  let coord = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'coordinator' } });
  let builder = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'builder' } });
  let auditor = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'spec-auditor' } });
  let verifier = createMcpClient({
    env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'verifier', DF_VERIFY_TIMEOUT_SEC: '120' },
  });

  try {
    await Promise.all([coord.init(), builder.init(), auditor.init(), verifier.init()]);
    const prep = await coord.callTool('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\nGET /health -> 200\nGET /info -> 200\n' });
    assert.equal(prep.payload.ok, true);

    // Scenario 4: Tests arrive BEFORE commit -> COLLECTING
    await seedSuiteFiles(auditor, 1, { extraSleepSec: 4, version: 1 });
    const reg1 = await auditor.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 });
    assert.equal(reg1.payload.ok, true);
    assert.equal(reg1.payload.current_state, 'COLLECTING');

    await seedServiceFiles(builder, 1, { version: 1 });
    const com1 = await builder.callTool('dfmcp_commit', { stage: 1, summary: 'v1' });
    assert.equal(com1.payload.ok, true);
    assert.equal(com1.payload.current_state, 'READY');

    // Scenario 6 & 7: Start slow verification in background, test overlapping dfmcp_verify AND new commit during verify!
    const verifyPromise1 = verifier.callTool('dfmcp_verify', {
      stage: 1,
      commit_sha: com1.payload.commit_sha,
      spec_tests_sha256: reg1.payload.spec_tests_sha256,
    });

    // Wait until state transitions to VERIFYING.
    let seenVerifying = false;
    for (let i = 0; i < 60; i += 1) {
      const st = await coord.callTool('dfmcp_status', { stage: 1 });
      if (st.payload.current_state === 'VERIFYING') {
        seenVerifying = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(seenVerifying, true, 'Expected stage-1 to enter VERIFYING');

    // Concurrent verifier #2 must be rejected with VERIFICATION_IN_PROGRESS.
    const verifier2 = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'verifier' } });
    await verifier2.init();
    const dupVerify = await verifier2.callTool('dfmcp_verify', {
      stage: 1,
      commit_sha: com1.payload.commit_sha,
    });
    assert.equal(dupVerify.payload.ok, false);
    assert.equal(dupVerify.payload.code, 'VERIFICATION_IN_PROGRESS');
    await verifier2.close();

    // Builder creates v2 commit WHILE v1 verification is running!
    await seedServiceFiles(builder, 1, { version: 2 });
    const com2 = await builder.callTool('dfmcp_commit', { stage: 1, summary: 'v2 mid-verify' });
    assert.equal(com2.payload.ok, true);

    const vRes1 = await verifyPromise1;
    assert.equal(vRes1.payload.ok, false);
    assert.equal(vRes1.payload.code, 'STALE_RESULT');
    assert.equal(vRes1.payload.stale, true);

    // Scenario 9: stale/old v1 cannot authorize sealing!
    const sealStale = await verifier.callTool('dfmcp_seal', {
      stage: 1,
      commit_sha: com1.payload.commit_sha,
      spec_tests_sha256: reg1.payload.spec_tests_sha256,
    });
    assert.equal(sealStale.payload.ok, false);
    assert.equal(sealStale.payload.code, 'PROOF_REQUIRED');

    // Scenario 8: Updated tests during verification -> also STALE_RESULT!
    const verifyPromise2 = verifier.callTool('dfmcp_verify', { stage: 1, commit_sha: com2.payload.commit_sha });
    let seenVerifying2 = false;
    for (let i = 0; i < 60; i += 1) {
      const st = await coord.callTool('dfmcp_status', { stage: 1 });
      if (st.payload.current_state === 'VERIFYING') {
        seenVerifying2 = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(seenVerifying2, true);
    await seedSuiteFiles(auditor, 1, { extraSleepSec: 0, version: 2 });
    const reg2 = await auditor.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 });
    assert.equal(reg2.payload.ok, true);

    const vRes2 = await verifyPromise2;
    assert.equal(vRes2.payload.ok, false);
    assert.equal(vRes2.payload.code, 'STALE_RESULT');

    // Clean verify on current (com2, reg2) passes!
    const vPass = await verifier.callTool('dfmcp_verify', {
      stage: 1,
      commit_sha: com2.payload.commit_sha,
      spec_tests_sha256: reg2.payload.spec_tests_sha256,
    });
    assert.equal(vPass.payload.ok, true);
    assert.equal(vPass.payload.current_state, 'VERIFIED');

    // Scenario 11: Restart MCP processes cleanly and verify state is preserved before sealing!
    await Promise.all([coord.close(), builder.close(), auditor.close(), verifier.close()]);
    verifier = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'verifier' } });
    coord = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'coordinator' } });
    await Promise.all([verifier.init(), coord.init()]);

    const postRestartStatus = await verifier.callTool('dfmcp_status', { stage: 1 });
    assert.equal(postRestartStatus.payload.current_state, 'VERIFIED');

    // Scenario 13: Simulate interrupted sealing (SEALING_STARTED + git merged onto main, crashed before tag/STAGE_SEALED)
    const resultDir = path.join(runRoot, 'result');
    execFileSync('git', ['-C', resultDir, 'checkout', 'main']);
    execFileSync('git', ['-C', resultDir, 'merge', '--no-ff', '-m', 'Simulated pre-crash merge', com2.payload.commit_sha], {
      env: { ...process.env, DF_MCP_INTERNAL_COMMIT: '1' },
    });
    const statePath = path.join(runRoot, 'scratch', 'stage-1-state.json');
    const stJson = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    stJson.current_state = 'SEALING';
    fs.writeFileSync(statePath, JSON.stringify(stJson, null, 2) + '\n');
    appendEvent(path.join(runRoot, 'scratch'), {
      run_id: stJson.run_id,
      stage: 1,
      generation: stJson.generation,
      revision: stJson.revision,
      acting_role: 'verifier',
      event_type: 'SEALING_STARTED',
      previous_state: 'VERIFIED',
      new_state: 'SEALING',
      artifact_ids: {
        candidate_commit_sha: com2.payload.commit_sha,
        spec_tests_sha256: reg2.payload.spec_tests_sha256,
        binding_digest: stJson.valid_proof?.binding_digest,
      },
    });

    const sealRecovered = await verifier.callTool('dfmcp_seal', {
      stage: 1,
      commit_sha: com2.payload.commit_sha,
      spec_tests_sha256: reg2.payload.spec_tests_sha256,
    });
    assert.equal(sealRecovered.payload.ok, true);
    assert.equal(sealRecovered.payload.tag, 'stage-1-green');
    assert.equal(sealRecovered.payload.recovered, true);

    // Scenario 14: Duplicate seal produces no duplicate git effects or duplicate MEMORY.md entries.
    const headBeforeDup = execFileSync('git', ['-C', resultDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const dupSeal = await verifier.callTool('dfmcp_seal', {
      stage: 1,
      commit_sha: com2.payload.commit_sha,
      spec_tests_sha256: reg2.payload.spec_tests_sha256,
    });
    assert.equal(dupSeal.payload.ok, true);
    assert.equal(dupSeal.payload.already_sealed, true);
    assert.equal(execFileSync('git', ['-C', resultDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), headBeforeDup);
    assert.equal(fs.readFileSync(path.join(runRoot, 'scratch', 'MEMORY.md'), 'utf8').match(/## Stage 1/g).length, 1);

    // Scenario 17: Deterministic replay matches persisted state & metrics!
    const scratchDir = path.join(runRoot, 'scratch');
    const replay = replayEventLog({ eventsPath: path.join(scratchDir, 'events.jsonl'), strict: true });
    assert.equal(replay.ok, true);
    assert.equal(replay.stages['1'].current_state, 'SEALED');
    assert.equal(replay.stages['1'].invalidated_proofs_count >= 2 || replay.stages['1'].verification_history.length === 3, true);
    const { metrics } = collectRunMetrics({ scratchDir });
    assert.equal(metrics.stagesPassed, 1);
    assert.equal(metrics.actualVerificationAttempts, replay.metrics.actualVerificationAttempts);
    assert.equal(metrics.invalidatedProofs, replay.metrics.invalidatedProofs);
    assert.equal(runReplayCli(['--run-root', runRoot, '--strict', '--compare-state']), 0);
  } finally {
    await Promise.all([
      coord.close().catch(() => {}),
      builder.close().catch(() => {}),
      auditor.close().catch(() => {}),
      verifier.close().catch(() => {}),
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scenarios 10 & 12: missing earlier-stage tests block verification and timeout enters RECOVERY cleanly without failure_count', async () => {
  const { tmpDir, runRoot } = makeTempRun();
  const { resultDir, scratchDir } = initRunDirectories({ runRoot });
  fs.mkdirSync(path.join(resultDir, 'stage-1'), { recursive: true });
  fs.writeFileSync(path.join(resultDir, 'stage-1', 'server.py'), 'import os\nPORT=8080\n# /health\n');
  fs.writeFileSync(path.join(resultDir, 'stage-1', 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n');
  fs.writeFileSync(path.join(resultDir, 'stage-1', 'RUN.md'), '# Run\n');
  execFileSync('git', ['-C', resultDir, 'add', '--all']);
  execFileSync('git', ['-C', resultDir, 'commit', '-m', 's1'], { env: { ...process.env, DF_MCP_INTERNAL_COMMIT: '1' } });
  execFileSync('git', ['-C', resultDir, 'tag', 'stage-1-green', 'HEAD']);

  const coord = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'coordinator' } });
  const builder = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'builder' } });
  const auditor = createMcpClient({ env: { DF_RUN_ROOT: runRoot, DF_SEAT_ROLE: 'spec-auditor' } });
  const verifier = createMcpClient({
    env: {
      DF_RUN_ROOT: runRoot,
      DF_SEAT_ROLE: 'verifier',
      DF_SUITE_TIMEOUT_SEC: '2',
      DF_VERIFY_TIMEOUT_SEC: '25',
    },
  });

  try {
    await Promise.all([coord.init(), builder.init(), auditor.init(), verifier.init()]);
    await coord.callTool('dfmcp_prepare', { stage: 2, spec_text: '# Stage 2\n' });
    await seedServiceFiles(builder, 2);
    const com2 = await builder.callTool('dfmcp_commit', { stage: 2, summary: 's2' });
    await seedSuiteFiles(auditor, 2, { extraSleepSec: 15 }); // Exceeds DF_SUITE_TIMEOUT_SEC=2
    const reg2 = await auditor.callTool('dfmcp_register_tests', { stage: 2, clauses_count: 2 });
    assert.equal(reg2.payload.ok, true);

    // Scenario 10: Stage 1 checks missing -> MISSING_CUMULATIVE_TESTS!
    const missingPre = await verifier.callTool('dfmcp_verify', { stage: 2, commit_sha: com2.payload.commit_sha });
    assert.equal(missingPre.payload.ok, false);
    assert.equal(missingPre.payload.code, 'MISSING_CUMULATIVE_TESTS');

    // Now seed Stage 1 checks so Stage 2 suite can run and hit the 2s watchdog timeout.
    const checks1 = path.join(scratchDir, 'checks', 'stage-1');
    fs.mkdirSync(checks1, { recursive: true });
    fs.writeFileSync(path.join(checks1, 'test_stage_1.py'), 'import os, httpx\nBASE=os.environ["BASE_URL"]\ndef test_h():\n    r=httpx.get(f"{BASE}/health", timeout=2.0)\n    assert r.status_code==200\n    assert r.json()["status"]=="ok"\ndef test_i():\n    assert True\n');

    const timedOut = await verifier.callTool('dfmcp_verify', {
      stage: 2,
      commit_sha: com2.payload.commit_sha,
      spec_tests_sha256: reg2.payload.spec_tests_sha256,
    });
    assert.equal(timedOut.payload.ok, false);
    assert.equal(timedOut.payload.result_code, 'TIMEOUT');
    assert.equal(timedOut.payload.current_state, 'RECOVERY');

    const statusAfter = await verifier.callTool('dfmcp_status', { stage: 2 });
    assert.equal(statusAfter.payload.current_state, 'RECOVERY');
    assert.equal(statusAfter.payload.retries.timeout_count, 1);
    assert.equal(statusAfter.payload.retries.failure_count, 0);
  } finally {
    await Promise.all([coord.close(), builder.close(), auditor.close(), verifier.close()]);
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scenario 15b: codex-df-seat.sh applies features.shell_tool=false for coordinator/spec-auditor/verifier but not builder', () => {
  const wrapper = path.resolve(__dirname, '../../scripts/codex-df-seat.sh');
  const scriptText = fs.readFileSync(wrapper, 'utf8');
  assert.match(scriptText, /coordinator\|.*spec-auditor.*\|.*verifier|== "coordinator"/);
  assert.match(scriptText, /features\.shell_tool=false/);
});

test('scenario 21: official verification mode fails closed with HARNESS_INCOMPATIBLE when track or harness is missing', async () => {
  const { tmpDir, runRoot } = makeTempRun();
  const fakeHarnessRoot = path.join(tmpDir, 'fake-harness');
  fs.mkdirSync(path.join(fakeHarnessRoot, 'harness'), { recursive: true });
  fs.mkdirSync(path.join(fakeHarnessRoot, 'challenges'), { recursive: true });

  try {
    const cfgMissingTrack = parseConfig([], {
      DF_RUN_ROOT: runRoot,
      DF_SEAT_ROLE: 'verifier',
      DF_VERIFICATION_MODE: 'official',
      DF_TRACK: 'nonexistent-track',
      DF_HARNESS_ROOT: fakeHarnessRoot,
    });
    const res1 = await handleToolCall(
      { name: 'dfmcp_verify', arguments: { stage: 1, commit_sha: '0'.repeat(40) } },
      cfgMissingTrack,
    );
    const body1 = JSON.parse(res1.content[0].text);
    assert.equal(body1.ok, false);
    assert.equal(body1.code, 'HARNESS_INCOMPATIBLE');

    const cfgNoRoot = parseConfig([], {
      DF_RUN_ROOT: runRoot,
      DF_SEAT_ROLE: 'verifier',
      DF_VERIFICATION_MODE: 'official',
      DF_TRACK: 'some-track',
    });
    const res2 = await handleToolCall(
      { name: 'dfmcp_verify', arguments: { stage: 1, commit_sha: '0'.repeat(40) } },
      cfgNoRoot,
    );
    const body2 = JSON.parse(res2.content[0].text);
    assert.equal(body2.ok, false);
    assert.equal(body2.code, 'HARNESS_INCOMPATIBLE');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
