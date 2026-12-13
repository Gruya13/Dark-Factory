import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleToolCall, parseConfig } from '../src/dark-factory-mcp.mjs';
import { GATE_RESULT_CODES, runOfficialHarnessGate } from '../src/docker-offline-gate.mjs';
import { initRunDirectories } from '../src/stage-workspace.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const LAUNCH_SCRIPT = path.join(REPO_ROOT, 'scripts/launch-factory-run.sh');
const RESET_SCRIPT = path.join(REPO_ROOT, 'scripts/reset-live-room.sh');
const JUDGE_SCRIPT = path.join(REPO_ROOT, 'scripts/judge-verify.sh');
const STARFIELD_ROOT = path.join(REPO_ROOT, 'arena/starfield-buildathon-2026');

function makeTempDir(prefix = 'df-starfield-audit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function callJson(name, args, config) {
  return handleToolCall({ name, arguments: args }, config)
    .then((res) => JSON.parse(res.content[0].text));
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function validServerPy() {
  return [
    'import http.server, json, os',
    'class H(http.server.BaseHTTPRequestHandler):',
    '    def do_GET(self):',
    '        if self.path == "/health":',
    '            self.send_response(200)',
    '            self.send_header("Content-Type", "application/json")',
    '            self.end_headers()',
    '            self.wfile.write(b\'{"status":"ok"}\')',
    '            return',
    '        self.send_response(404)',
    '        self.end_headers()',
    'if __name__ == "__main__":',
    '    http.server.ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), H).serve_forever()',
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
    'def test_not_found():',
    '    r = httpx.get(f"{BASE_URL}/missing", timeout=2.0)',
    '    assert r.status_code == 404',
    '',
  ].join('\n');
}

function writeFakeHarnessPython(binPath, modeFileOrLiteral) {
  writeExecutable(
    binPath,
    `#!/usr/bin/env python3
import json, pathlib, sys
args = sys.argv[1:]
if "--help" in args:
    print("usage: python -m harness")
    sys.exit(0)
mode = ${JSON.stringify(modeFileOrLiteral)}
out_dir = None
if "--out" in args:
    out_dir = pathlib.Path(args[args.index("--out") + 1])
    out_dir.mkdir(parents=True, exist_ok=True)
if mode == "infra_error_once":
    state_flag = pathlib.Path(${JSON.stringify(path.join(path.dirname(binPath), 'once.flag'))})
    if not state_flag.exists():
        state_flag.write_text("1")
        (out_dir / "report.json").write_text(json.dumps({
            "track": "exposure",
            "state": "error",
            "checks": {},
            "results": {"1": "error"},
            "claimed_stage": None,
            "overshoot": None,
        }))
        (out_dir / "startup.log").write_text("docker info gave no CPU count: Cannot connect to the Docker daemon\\n")
        print("harness could not complete: docker info gave no CPU count", file=sys.stderr)
        sys.exit(3)
    (out_dir / "report.json").write_text(json.dumps({
        "track": "exposure",
        "state": "completed",
        "checks": {"1": {"files": {"test_ok.py": {"passed": 1, "total": 1}}}},
        "results": {"1": "pass"},
        "claimed_stage": 1,
        "overshoot": None,
    }))
    sys.exit(0)
elif mode == "infra_error":
    (out_dir / "report.json").write_text(json.dumps({
        "track": "exposure",
        "state": "error",
        "checks": {},
        "results": {"1": "error"},
        "claimed_stage": None,
        "overshoot": None,
    }))
    (out_dir / "startup.log").write_text("Cannot connect to the Docker daemon at unix:///var/run/docker.sock\\n")
    print("harness could not complete: Cannot connect to the Docker daemon", file=sys.stderr)
    sys.exit(3)
elif mode == "build_error":
    (out_dir / "report.json").write_text(json.dumps({
        "track": "exposure",
        "state": "error",
        "checks": {},
        "results": {"1": "error"},
        "claimed_stage": None,
        "overshoot": None,
    }))
    (out_dir / "startup.log").write_text("docker build failed:\\nCOPY missing.txt . -> not found\\n")
    sys.exit(3)
elif mode == "test_failure":
    (out_dir / "report.json").write_text(json.dumps({
        "track": "exposure",
        "state": "completed",
        "checks": {"1": {"files": {"test_stage_1.py": {"passed": 0, "total": 2}}}},
        "results": {"1": "fail"},
        "claimed_stage": None,
        "overshoot": None,
    }))
    (out_dir / "stage-1.log").write_text("FAILED test_stage_1.py::test_contract - assert 500 == 200\\n")
    sys.exit(1)
sys.exit(0)
`,
  );
}

test('starfield-audit: runOfficialHarnessGate distinguishes infra error vs build failure vs test failure', async () => {
  const tmpDir = makeTempDir('df-gate-classify-');
  const fakeHarness = path.join(tmpDir, 'harness-root');
  const fakeResult = path.join(tmpDir, 'result');
  fs.mkdirSync(fakeHarness, { recursive: true });
  fs.mkdirSync(fakeResult, { recursive: true });

  try {
    const infraPy = path.join(tmpDir, 'py-infra.py');
    writeFakeHarnessPython(infraPy, 'infra_error');
    const infraRes = await runOfficialHarnessGate({
      harnessRoot: fakeHarness,
      pythonBin: infraPy,
      track: 'exposure',
      resultDir: fakeResult,
      stage: 1,
      outDir: path.join(tmpDir, 'out-infra'),
    });
    assert.equal(infraRes.ok, false);
    assert.equal(infraRes.resultCode, GATE_RESULT_CODES.INFRASTRUCTURE_ERROR);
    assert.equal(infraRes.failurePhase, 'official_harness_infra');
    assert.equal(infraRes.reportState, 'error');

    const buildPy = path.join(tmpDir, 'py-build.py');
    writeFakeHarnessPython(buildPy, 'build_error');
    const buildRes = await runOfficialHarnessGate({
      harnessRoot: fakeHarness,
      pythonBin: buildPy,
      track: 'exposure',
      resultDir: fakeResult,
      stage: 1,
      outDir: path.join(tmpDir, 'out-build'),
    });
    assert.equal(buildRes.ok, false);
    assert.equal(buildRes.resultCode, GATE_RESULT_CODES.BUILD_FAILURE);
    assert.equal(buildRes.failurePhase, 'official_harness_build');

    const testPy = path.join(tmpDir, 'py-test.py');
    writeFakeHarnessPython(testPy, 'test_failure');
    const testRes = await runOfficialHarnessGate({
      harnessRoot: fakeHarness,
      pythonBin: testPy,
      track: 'exposure',
      resultDir: fakeResult,
      stage: 1,
      outDir: path.join(tmpDir, 'out-test'),
    });
    assert.equal(testRes.ok, false);
    assert.equal(testRes.resultCode, GATE_RESULT_CODES.TEST_FAILURE);
    assert.equal(testRes.failurePhase, 'official_harness');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('starfield-audit: official CLI state=error transitions to RECOVERY and allows same-pair retry without ALREADY_FAILED', async () => {
  const tmpDir = makeTempDir('df-official-recovery-');
  const runRoot = path.join(tmpDir, 'run');
  const harnessRoot = path.join(tmpDir, 'harness');
  const specDir = path.join(harnessRoot, 'challenges', 'exposure', 'spec');
  fs.mkdirSync(specDir, { recursive: true });
  fs.mkdirSync(path.join(harnessRoot, 'harness'), { recursive: true });
  fs.writeFileSync(path.join(harnessRoot, 'harness', '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(specDir, 'stage-1.md'), '# Stage 1\nGET /health\n', 'utf8');
  const fakePy = path.join(tmpDir, 'py-once.py');
  writeFakeHarnessPython(fakePy, 'infra_error_once');

  try {
    const baseCfg = parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--track', 'exposure',
      '--harness-root', harnessRoot,
      '--harness-python', fakePy,
      '--spec-dir', specDir,
    ], {});

    const coord = { ...baseCfg, seatRole: 'coordinator' };
    const builder = { ...baseCfg, seatRole: 'builder' };
    const auditor = { ...baseCfg, seatRole: 'spec-auditor' };
    const verifier = {
      ...baseCfg,
      seatRole: 'verifier',
      _isolatedGateRunner: async () => ({
        ok: true,
        resultCode: 'PASS',
        stage: 1,
        networkIsolated: true,
        healthReadyMs: 20,
        suites: [{ stage: 1, passed: true, exitCode: 0, durationMs: 10, timedOut: false }],
        containerLogs: '',
        failurePhase: null,
        error: null,
      }),
    };

    const prep = await callJson('dfmcp_prepare', { stage: 1 }, coord);
    assert.equal(prep.ok, true);
    for (const [f, content] of Object.entries({
      'server.py': validServerPy(),
      Dockerfile: 'FROM python:3.12-alpine\nCMD ["python3","server.py"]\n',
      'RUN.md': '# Run\n',
    })) {
      const w = await callJson('dfmcp_write_file', { stage: 1, path: f, content }, builder);
      assert.equal(w.ok, true);
    }
    const commit = await callJson('dfmcp_commit', { stage: 1, summary: 'stage 1' }, builder);
    assert.equal(commit.ok, true);

    const wTest = await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, auditor);
    assert.equal(wTest.ok, true, JSON.stringify(wTest));
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 1 }, auditor);
    assert.equal(reg.ok, true, JSON.stringify(reg));

    // 1st verification: official harness returns state=error infra failure -> RECOVERY (NOT NEEDS_FIX).
    const firstVerify = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: commit.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
    }, verifier);
    assert.equal(firstVerify.ok, false);
    assert.equal(firstVerify.result_code, 'INFRASTRUCTURE_ERROR');
    assert.equal(firstVerify.current_state, 'RECOVERY');
    assert.match(firstVerify.next_action, /bounded retry/i);

    const statusDuringRecovery = await callJson('dfmcp_status', { stage: 1 }, verifier);
    assert.equal(statusDuringRecovery.current_state, 'RECOVERY');
    assert.equal(statusDuringRecovery.retries.failure_count, 0);
    assert.equal(statusDuringRecovery.retries.recovery_count, 1);

    // 2nd verification with the SAME pair succeeds (not blocked by ALREADY_FAILED).
    const retryVerify = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: commit.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
    }, verifier);
    assert.equal(retryVerify.ok, true, JSON.stringify(retryVerify));
    assert.equal(retryVerify.current_state, 'VERIFIED');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('starfield-audit: test_failure on official harness still sets NEEDS_FIX and blocks duplicate pair with ALREADY_FAILED', async () => {
  const tmpDir = makeTempDir('df-official-testfail-');
  const runRoot = path.join(tmpDir, 'run');
  const harnessRoot = path.join(tmpDir, 'harness');
  const specDir = path.join(harnessRoot, 'challenges', 'exposure', 'spec');
  fs.mkdirSync(specDir, { recursive: true });
  fs.mkdirSync(path.join(harnessRoot, 'harness'), { recursive: true });
  fs.writeFileSync(path.join(harnessRoot, 'harness', '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(specDir, 'stage-1.md'), '# Stage 1\nGET /health\n', 'utf8');
  const fakePy = path.join(tmpDir, 'py-fail.py');
  writeFakeHarnessPython(fakePy, 'test_failure');

  try {
    const baseCfg = parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--track', 'exposure',
      '--harness-root', harnessRoot,
      '--harness-python', fakePy,
      '--spec-dir', specDir,
    ], {});

    await callJson('dfmcp_prepare', { stage: 1 }, { ...baseCfg, seatRole: 'coordinator' });
    const builder = { ...baseCfg, seatRole: 'builder' };
    for (const [f, content] of Object.entries({
      'server.py': validServerPy(),
      Dockerfile: 'FROM python:3.12-alpine\nCMD ["python3","server.py"]\n',
      'RUN.md': '# Run\n',
    })) {
      await callJson('dfmcp_write_file', { stage: 1, path: f, content }, builder);
    }
    const commit = await callJson('dfmcp_commit', { stage: 1, summary: 'stage 1' }, builder);
    assert.equal(commit.ok, true, JSON.stringify(commit));
    const auditor = { ...baseCfg, seatRole: 'spec-auditor' };
    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy() }, auditor);
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 1 }, auditor);
    assert.equal(reg.ok, true, JSON.stringify(reg));
    const verifier = {
      ...baseCfg,
      seatRole: 'verifier',
      _isolatedGateRunner: async () => ({
        ok: true,
        resultCode: 'PASS',
        stage: 1,
        networkIsolated: true,
        healthReadyMs: 20,
        suites: [{ stage: 1, passed: true, exitCode: 0, durationMs: 10, timedOut: false }],
        containerLogs: '',
        failurePhase: null,
        error: null,
      }),
    };

    const fail1 = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: commit.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
    }, verifier);
    assert.equal(fail1.ok, false);
    assert.equal(fail1.result_code, 'TEST_FAILURE');
    assert.equal(fail1.current_state, 'NEEDS_FIX');

    const fail2 = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: commit.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
    }, verifier);
    assert.equal(fail2.ok, false);
    assert.equal(fail2.code, 'ALREADY_FAILED');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('starfield-audit: launch-factory-run.sh blocks send when team incomplete, coord_id empty, or proxy usageLog fails', async () => {
  const tmpDir = makeTempDir('df-launch-team-');
  const fakeHome = path.join(tmpDir, 'home');
  const bandLog = path.join(tmpDir, 'band-calls.log');
  const fakeBand = path.join(tmpDir, 'mock-band.sh');
  const runIds = [];

  let failUsageLog = false;
  let activeUsageLogPath = null;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', usageLogPath: activeUsageLogPath }));
        return;
      }
      if (req.method === 'POST' && req.url === '/admin/usage-log') {
        if (failUsageLog) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'forced error' }));
          return;
        }
        const parsed = JSON.parse(body || '{}');
        activeUsageLogPath = parsed.usageLogPath || null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, usageLogPath: activeUsageLogPath }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  fs.mkdirSync(fakeHome, { recursive: true });
  writeExecutable(
    fakeBand,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> ${JSON.stringify(bandLog)}
mode="\${MOCK_BAND_MODE:-all_ok}"
cmd="\${1:-}"
sub="\${2:-}"
if [[ "$cmd" == "list" ]]; then
  if [[ "$mode" == "one_connected" ]]; then
    echo "grujovic.igor89/df-coordinator  Connected  codex"
  elif [[ "$mode" == "one_reconnecting" ]]; then
    echo "grujovic.igor89/df-coordinator  Connected     codex"
    echo "grujovic.igor89/df-builder      Connected     codex"
    echo "grujovic.igor89/df-spec-auditor Reconnecting  codex"
    echo "grujovic.igor89/df-verifier     Connected     codex"
  else
    echo "grujovic.igor89/df-coordinator  Connected  codex"
    echo "grujovic.igor89/df-builder      Connected  codex"
    echo "grujovic.igor89/df-spec-auditor Connected  codex"
    echo "grujovic.igor89/df-verifier     Connected  codex"
  fi
  exit 0
fi
if [[ "$cmd" == "chat" && "$sub" == "new" ]]; then
  echo "room-123"
  exit 0
fi
if [[ "$cmd" == "room" && "$sub" == "participants" ]]; then
  if [[ "$mode" == "missing_participant" ]]; then
    echo "grujovic.igor89/df-coordinator  (id=cid-1)"
    echo "grujovic.igor89/df-builder      (id=bid-1)"
    echo "grujovic.igor89/df-verifier     (id=vid-1)"
  elif [[ "$mode" == "empty_coord_id" ]]; then
    echo "grujovic.igor89/df-coordinator  (role=coordinator)"
    echo "grujovic.igor89/df-builder      (id=bid-1)"
    echo "grujovic.igor89/df-spec-auditor (id=aid-1)"
    echo "grujovic.igor89/df-verifier     (id=vid-1)"
  else
    echo "grujovic.igor89/df-coordinator  (id=cid-1)"
    echo "grujovic.igor89/df-builder      (id=bid-1)"
    echo "grujovic.igor89/df-spec-auditor (id=aid-1)"
    echo "grujovic.igor89/df-verifier     (id=vid-1)"
  fi
  exit 0
fi
exit 0
`,
  );

  const runLaunch = async (mode, tag) => {
    const runId = `test-team-${tag}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    runIds.push(runId);
    fs.rmSync(bandLog, { force: true });
    const res = await new Promise((resolve, reject) => {
      const child = spawn(
        'bash',
        [
          LAUNCH_SCRIPT,
          '--preset', 'proxy-only',
          '--track', 'toy',
          '--run-id', runId,
          '--proxy-url', `http://127.0.0.1:${port}/v1`,
        ],
        {
          env: {
            ...process.env,
            HOME: fakeHome,
            BAND_BIN: fakeBand,
            MOCK_BAND_MODE: mode,
            DF_SEAT_READY_ATTEMPTS: '1',
            DF_SEAT_READY_SLEEP: '0',
          },
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`launch-factory-run.sh timed out (${mode})`));
      }, 15_000);
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    });
    const calls = fs.existsSync(bandLog) ? fs.readFileSync(bandLog, 'utf8') : '';
    return { res, calls };
  };

  try {
    // 1. Only 1 seat connected -> must exit non-zero and never call room send.
    const c1 = await runLaunch('one_connected', '1c');
    assert.notEqual(c1.res.status, 0);
    assert.match(c1.res.stderr, /TEAM_INCOMPLETE/);
    assert.doesNotMatch(c1.calls, /room send/);

    // 2. 3 Connected + 1 Reconnecting -> must exit non-zero and never call room send.
    const c2 = await runLaunch('one_reconnecting', '1r');
    assert.notEqual(c2.res.status, 0);
    assert.match(c2.res.stderr, /TEAM_INCOMPLETE/);
    assert.doesNotMatch(c2.calls, /room send/);

    // 3. All Connected in list, but 1 missing from room participants -> must fail before room send.
    const c3 = await runLaunch('missing_participant', 'mp');
    assert.notEqual(c3.res.status, 0);
    assert.match(c3.res.stderr, /ROOM_PARTICIPANTS_INCOMPLETE/);
    assert.doesNotMatch(c3.calls, /room send/);

    // 4. Empty coordinator ID -> must fail before room send.
    const c4 = await runLaunch('empty_coord_id', 'ec');
    assert.notEqual(c4.res.status, 0);
    assert.match(c4.res.stderr, /COORD_ID_INVALID/);
    assert.doesNotMatch(c4.calls, /room send/);

    // 5. Proxy /admin/usage-log returns 500 -> must fail before band create/send.
    failUsageLog = true;
    const c5 = await runLaunch('all_ok', 'proxyfail');
    assert.notEqual(c5.res.status, 0);
    assert.match(c5.res.stderr, /PROXY_USAGE_LOG_FAILED/);
    assert.doesNotMatch(c5.calls, /room send/);
    failUsageLog = false;

    // 6. All 4 Connected, all in room, single COORD_ID, proxy healthy -> LAUNCHED_OK.
    const c6 = await runLaunch('all_ok', 'ok');
    assert.equal(c6.res.status, 0, c6.res.stderr);
    assert.match(c6.res.stdout, /LAUNCHED_OK/);
    assert.match(c6.res.stdout, /coord_id=cid-1/);
    assert.match(c6.calls, /room send room-123 --mention cid-1/);
  } finally {
    srv.close();
    for (const rid of runIds) {
      const rr = path.join(REPO_ROOT, 'runs', rid);
      makeWritable(rr);
      fs.rmSync(rr, { recursive: true, force: true });
    }
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('starfield-audit: reset-live-room.sh preserves rooms by default and requires --delete-all-rooms', () => {
  const helpOut = execFileSync('bash', [RESET_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /--delete-all-rooms/);
  assert.match(helpOut, /--prune-docker/);
  const src = fs.readFileSync(RESET_SCRIPT, 'utf8');
  assert.match(src, /DELETE_ALL_ROOMS="0"/);
  assert.match(src, /if \[\[ "\$DELETE_ALL_ROOMS" == "1" \]\]/);
});

test('starfield-audit: judge-verify.sh checks summary.json claimed/overshoot and supports --strict-committed', () => {
  const tmpDir = makeTempDir('df-judge-summary-');
  const runRoot = path.join(tmpDir, 'run');
  const resultDir = path.join(runRoot, 'result');
  const scratchDir = path.join(runRoot, 'scratch');
  const stage1Dir = path.join(resultDir, 'stage-1');
  const mandatesDir = path.join(resultDir, 'mandates');
  const harnessRoot = path.join(tmpDir, 'mock-harness');
  const roomJsonPath = path.join(tmpDir, 'room.json');
  const fakeBin = path.join(tmpDir, 'bin');

  try {
    fs.mkdirSync(stage1Dir, { recursive: true });
    fs.mkdirSync(mandatesDir, { recursive: true });
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.mkdirSync(path.join(harnessRoot, 'challenges', 'toy'), { recursive: true });
    fs.writeFileSync(path.join(resultDir, 'README.md'), '# Repo\n');
    fs.writeFileSync(path.join(resultDir, 'FACTORY.md'), '# Factory\n');
    for (const role of ['coordinator', 'builder', 'spec-auditor', 'verifier']) {
      fs.copyFileSync(
        path.join(REPO_ROOT, 'factory/mandates', `${role}.md`),
        path.join(mandatesDir, `${role}.md`),
      );
    }
    fs.writeFileSync(path.join(stage1Dir, 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python3","server.py"]\n');
    fs.writeFileSync(path.join(stage1Dir, 'RUN.md'), '# Run\n');
    fs.writeFileSync(path.join(stage1Dir, 'server.py'), validServerPy());

    const msg = (id, sId, sName, content) => ({
      id, senderId: sId, senderName: sName, senderType: 'Agent', messageType: 'text',
      content, insertedAt: '2026-12-13T12:00:00Z', metadata: {}, threadId: null,
    });
    fs.writeFileSync(roomJsonPath, JSON.stringify({
      exportedAt: '2026-12-13T12:01:00Z',
      filters: {},
      scope: 'full',
      room: { id: 'r1', name: 'judge-summary-test' },
      messages: [
        msg('m1', 's1', 'coord', 'Go @[[s2]]'),
        msg('m2', 's2', 'builder', 'Commit @[[s3]]'),
        msg('m3', 's3', 'verifier', 'Done @[[s1]]'),
      ],
    }));

    execFileSync('git', ['-C', resultDir, 'init', '-b', 'main']);
    execFileSync('git', ['-C', resultDir, 'config', 'user.name', 'test']);
    execFileSync('git', ['-C', resultDir, 'config', 'user.email', 'test@local']);
    execFileSync('git', ['-C', resultDir, 'config', 'commit.gpgsign', 'false']);
    execFileSync('git', ['-C', resultDir, 'add', '--all']);
    execFileSync('git', ['-C', resultDir, 'commit', '-m', 'init']);

    // Mock docker so step 6 succeeds offline without hitting real docker daemon.
    writeExecutable(path.join(fakeBin, 'docker'), '#!/usr/bin/env bash\nexit 0\n');
    const summaryModeFile = path.join(tmpDir, 'summary-mode.txt');
    const mockPy = path.join(tmpDir, 'mock-harness-py.py');
    writeExecutable(
      mockPy,
      `#!/usr/bin/env python3
import json, pathlib, sys
args = sys.argv[1:]
mode = pathlib.Path(${JSON.stringify(summaryModeFile)}).read_text().strip()
if args[:2] == ["-m", "harness"]:
    sub = args[2]
    if sub == "check":
        sys.exit(0)
    if sub == "usage":
        out_path = pathlib.Path(args[args.index("--out") + 1])
        out_path.write_text(json.dumps({"sessions": 1, "models": {}}))
        sys.exit(0)
    if sub == "run":
        out_dir = pathlib.Path(args[args.index("--out") + 1])
        out_dir.mkdir(parents=True, exist_ok=True)
        claimed = (mode == "ok")
        overshoot = "2" if mode == "overshoot" else None
        (out_dir / "summary.json").write_text(json.dumps({
            "track": "toy",
            "folders": {"1": {"claimed": claimed, "share": 1.0 if claimed else 0.0, "overshoot": overshoot}},
        }))
        sys.exit(0)
if "-c" in args:
    sys.exit(0)
# Usage review python script vs summary verification script on stdin (args[0] == "-")
if len(args) >= 2 and args[0] == "-":
    if len(args) >= 3 and args[2].endswith("usage.json"):
        print("Declared models: ['qwen2.5-14b']")
        print("Usage sessions: 1, models: []")
        print('Usage review: {"model_flags": ""}')
        sys.exit(0)
    code = sys.stdin.read()
    sys.argv = ["-", *args[1:]]
    exec(compile(code, "<stdin>", "exec"), {"__name__": "__main__"})
`,
    );

    const runJudge = (extraArgs = []) => spawnSync(
      'bash',
      [
        JUDGE_SCRIPT,
        '--run-root', runRoot,
        '--room-json', roomJsonPath,
        '--track', 'toy',
        '--harness-root', harnessRoot,
        '--harness-python', mockPy,
        ...extraArgs,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
      },
    );

    // 1. --strict-committed rejects uncommitted room.json/usage.json.
    fs.writeFileSync(summaryModeFile, 'ok');
    const strictFail = runJudge(['--strict-committed']);
    assert.notEqual(strictFail.status, 0);
    assert.match(strictFail.stderr, /STRICT_COMMITTED_FAIL/);

    // 2. claimed=false in summary.json fails judge-verify even if harness exit code was 0.
    fs.writeFileSync(summaryModeFile, 'unclaimed');
    const unclaimedRes = runJudge();
    assert.notEqual(unclaimedRes.status, 0);
    assert.match(unclaimedRes.stderr, /SUMMARY_STAGE_NOT_CLAIMED/);

    // 3. overshoot in summary.json fails judge-verify.
    fs.writeFileSync(summaryModeFile, 'overshoot');
    const overshootRes = runJudge();
    assert.notEqual(overshootRes.status, 0);
    assert.match(overshootRes.stderr, /SUMMARY_STAGE_OVERSHOOT/);

    // 4. Commit room.json + usage.json and set summary mode ok -> passes --strict-committed cleanly.
    fs.copyFileSync(roomJsonPath, path.join(resultDir, 'room.json'));
    fs.writeFileSync(path.join(resultDir, 'usage.json'), JSON.stringify({ sessions: 1, models: {} }));
    execFileSync('git', ['-C', resultDir, 'add', 'room.json', 'usage.json']);
    execFileSync('git', ['-C', resultDir, 'commit', '-m', 'add room & usage']);
    fs.writeFileSync(summaryModeFile, 'ok');
    const okRes = runJudge(['--strict-committed']);
    assert.equal(okRes.status, 0, `${okRes.stdout}\n${okRes.stderr}`);
    assert.match(okRes.stdout, /JUDGE_VERIFY_OK .*room_committed=1 usage_committed=1/);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('starfield-audit: exposure stage-1 paginated dfmcp_read_spec reconstructs exact kickoff-manifest SHA-256', async () => {
  if (!fs.existsSync(path.join(STARFIELD_ROOT, 'kickoff-manifest.json'))) {
    return;
  }
  const tmpDir = makeTempDir('df-exposure-pagination-');
  const runRoot = path.join(tmpDir, 'run');
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(STARFIELD_ROOT, 'kickoff-manifest.json'), 'utf8'));
    const expectedSha = manifest['challenges/exposure/spec/stage-1.md'];
    const specDir = path.join(STARFIELD_ROOT, 'challenges', 'exposure', 'spec');

    const cfg = parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--track', 'exposure',
      '--harness-root', STARFIELD_ROOT,
      '--harness-python', path.join(STARFIELD_ROOT, '.venv/bin/python'),
      '--spec-dir', specDir,
    ], {});
    const coord = { ...cfg, seatRole: 'coordinator' };
    const prep = await callJson('dfmcp_prepare', { stage: 1 }, coord);
    assert.equal(prep.ok, true);
    assert.equal(prep.spec_sha256, expectedSha);

    // Verify paginated dfmcp_read_spec (default limit=8192) across multiple chunks for verifier role.
    const verifier = { ...cfg, seatRole: 'verifier' };
    let offset = 0;
    let combined = '';
    let pages = 0;
    for (;;) {
      const page = await callJson('dfmcp_read_spec', { stage: 1, offset }, verifier);
      assert.equal(page.ok, true);
      assert.equal(page.spec_sha256, expectedSha);
      combined += page.content;
      pages += 1;
      if (!page.has_more) {
        assert.equal(page.next_offset, null);
        break;
      }
      assert.ok(typeof page.next_offset === 'number' && page.next_offset > offset);
      offset = page.next_offset;
    }
    assert.ok(pages >= 2, `Expected multi-page exposure stage-1 spec read, got ${pages} page(s)`);
    assert.equal(crypto.createHash('sha256').update(combined, 'utf8').digest('hex'), expectedSha);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
