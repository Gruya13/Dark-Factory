import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

import {
  buildStageImage,
  checkStageDockerPrerequisites,
  runIsolatedServiceGate,
  runOfficialHarnessGate,
} from '../src/docker-offline-gate.mjs';

function makeMinimalServiceDir(rootDir, serverLogLine = 'SERVER_BOOT_OK') {
  const stageDir = path.join(rootDir, 'stage-2');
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
      '            body = json.dumps({"items": [1, 2]}).encode()',
      '        else:',
      '            self.send_response(404); self.end_headers(); return',
      '        self.send_response(200)',
      '        self.send_header("Content-Type", "application/json")',
      '        self.end_headers()',
      '        self.wfile.write(body)',
      'if __name__ == "__main__":',
      `    print(${JSON.stringify(serverLogLine)}, flush=True)`,
      '    port = int(os.environ.get("PORT", "8080"))',
      '    HTTPServer(("0.0.0.0", port), H).serve_forever()',
      '',
    ].join('\n'),
  );
  return stageDir;
}

function assertNoLeakedGateDockerResources() {
  const containers = execFileSync('docker', ['ps', '-a', '--format', '{{.Names}}'], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter((n) => /^(df-svc-|df-run-|df-probe-)/.test(n.trim()));
  const networks = execFileSync('docker', ['network', 'ls', '--filter', 'name=df-gate-', '--format', '{{.Name}}'], {
    encoding: 'utf8',
  }).trim();
  const images = execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter((n) => n.trim().startsWith('df-stage/'));
  assert.deepEqual(containers, []);
  assert.equal(networks, '');
  assert.deepEqual(images, []);
}

test('checkStageDockerPrerequisites catches missing Dockerfile, RUN.md, and nested .git', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-gate-prereq-'));
  try {
    fs.mkdirSync(path.join(tmpDir, '.git'));
    const res = checkStageDockerPrerequisites(tmpDir);
    assert.equal(res.ok, false);
    const joined = res.problems.join('\n');
    assert.match(joined, /Dockerfile/);
    assert.match(joined, /RUN\.md/);
    assert.match(joined, /\.git/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runIsolatedServiceGate enforces --internal offline network, cumulative pytest suites, and cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-gate-ok-'));
  try {
    const stageDir = makeMinimalServiceDir(tmpDir, 'BOOT_MARKER_PASS');
    const checksRoot = path.join(tmpDir, 'checks');
    fs.mkdirSync(path.join(checksRoot, 'stage-1'), { recursive: true });
    fs.mkdirSync(path.join(checksRoot, 'stage-2'), { recursive: true });

    // stage-1 suite uses os.environ["BASE_URL"]
    fs.writeFileSync(
      path.join(checksRoot, 'stage-1', 'test_s1.py'),
      [
        'import os, httpx',
        'def test_health():',
        '    r = httpx.get(f"{os.environ[\'BASE_URL\']}/health", timeout=2.0)',
        '    assert r.status_code == 200 and r.json() == {"status": "ok"}',
        '',
      ].join('\n'),
    );
    // stage-2 suite uses injected base_url fixture
    fs.writeFileSync(
      path.join(checksRoot, 'stage-2', 'test_s2.py'),
      [
        'import httpx',
        'def test_items(base_url):',
        '    r = httpx.get(f"{base_url}/items", timeout=2.0)',
        '    assert r.status_code == 200 and r.json() == {"items": [1, 2]}',
        '',
      ].join('\n'),
    );

    const res = await runIsolatedServiceGate({
      stageDir,
      stage: 2,
      checksRootDir: checksRoot,
      healthTimeoutSec: 30,
    });

    assert.equal(res.ok, true, `Expected gate pass, got error=${res.error} logs=${res.containerLogs}`);
    assert.equal(res.networkIsolated, true);
    assert.equal(res.suites.length, 2);
    assert.equal(res.suites[0].passed, true);
    assert.equal(res.suites[1].passed, true);
    assert.match(res.containerLogs, /BOOT_MARKER_PASS/);
    assertNoLeakedGateDockerResources();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runIsolatedServiceGate reports failurePhase=suites with containerLogs and cleans up resources', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-gate-fail-'));
  try {
    const stageDir = makeMinimalServiceDir(tmpDir, 'BOOT_MARKER_FAIL_TEST');
    const checksRoot = path.join(tmpDir, 'checks');
    fs.mkdirSync(path.join(checksRoot, 'stage-1'), { recursive: true });
    fs.writeFileSync(
      path.join(checksRoot, 'stage-1', 'test_fail.py'),
      [
        'import httpx',
        'def test_failing_contract(base_url):',
        '    r = httpx.get(f"{base_url}/items", timeout=2.0)',
        '    assert r.json()["items"] == [999]',
        '',
      ].join('\n'),
    );

    const res = await runIsolatedServiceGate({
      stageDir,
      stage: 1,
      checksRootDir: checksRoot,
      healthTimeoutSec: 30,
    });

    assert.equal(res.ok, false);
    assert.equal(res.failurePhase, 'suites');
    assert.equal(res.suites.length, 1);
    assert.equal(res.suites[0].passed, false);
    assert.match(res.containerLogs, /BOOT_MARKER_FAIL_TEST/);
    assertNoLeakedGateDockerResources();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runOfficialHarnessGate wraps official harness run --track toy --stage 1 --mode isolated', async () => {
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'df-official-harness-'));
  const outDir = path.join(outRoot, 'run-out');
  try {
    const res = await runOfficialHarnessGate({
      harnessRoot: path.join(REPO_ROOT, 'arena/tlv-buildathon-2026'),
      pythonBin: path.join(REPO_ROOT, 'arena/tlv-buildathon-2026/.venv/bin/python'),
      track: 'toy',
      resultDir: path.join(REPO_ROOT, 'runs/toy-spike/result'),
      stage: 1,
      outDir,
      healthTimeoutSec: 60,
    });

    assert.equal(res.ok, false);
    assert.equal(res.checks['1'].collected, 8);
    assert.equal(res.checks['1'].passed, 2);
    assert.equal(res.checks['1'].failed, 6);
    assert.ok(fs.existsSync(res.reportPath));
    assert.ok(typeof res.logsByStage['1'] === 'string' && res.logsByStage['1'].length > 0);
  } finally {
    fs.rmSync(outRoot, { recursive: true, force: true });
  }
});

test('buildStageImage enforces --network=none by default and blocks outbound network during build', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-gate-offline-build-'));
  try {
    const stageDir = path.join(tmpDir, 'stage-1');
    fs.mkdirSync(stageDir, { recursive: true });
    fs.writeFileSync(
      path.join(stageDir, 'Dockerfile'),
      [
        'FROM python:3.12-alpine',
        'RUN python -c "import urllib.request; urllib.request.urlopen(\'https://example.com\', timeout=3)"',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(stageDir, 'RUN.md'), '# Run\nOffline build test\n');

    await assert.rejects(
      () => buildStageImage(stageDir, { noCache: true }),
      /docker build failed/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runIsolatedServiceGate cleans up named runner, service, network, and image when a pytest suite times out', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-gate-timeout-'));
  try {
    const stageDir = makeMinimalServiceDir(tmpDir, 'BOOT_MARKER_TIMEOUT');
    const checksRoot = path.join(tmpDir, 'checks');
    fs.mkdirSync(path.join(checksRoot, 'stage-1'), { recursive: true });
    fs.writeFileSync(
      path.join(checksRoot, 'stage-1', 'test_hang.py'),
      [
        'import time',
        'def test_slow_suite():',
        '    time.sleep(20)',
        '',
      ].join('\n'),
    );

    const res = await runIsolatedServiceGate({
      stageDir,
      stage: 1,
      checksRootDir: checksRoot,
      healthTimeoutSec: 30,
      suiteTimeoutSec: 2,
    });

    assert.equal(res.ok, false);
    assert.equal(res.failurePhase, 'suites');
    assert.equal(res.suites.length, 1);
    assert.equal(res.suites[0].passed, false);
    assert.equal(res.suites[0].exitCode, 124);
    assertNoLeakedGateDockerResources();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runIsolatedServiceGate passes --implementation-stage and deselects ONLY superseded earlier-stage nodeids cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-gate-supersede-'));
  try {
    const stageDir = makeMinimalServiceDir(tmpDir, 'BOOT_MARKER_SUPERSEDE');
    const checksRoot = path.join(tmpDir, 'checks');
    fs.mkdirSync(path.join(checksRoot, 'stage-1'), { recursive: true });
    fs.mkdirSync(path.join(checksRoot, 'stage-2'), { recursive: true });

    fs.writeFileSync(
      path.join(checksRoot, 'stage-1', 'test_stage_1.py'),
      [
        'import os, httpx',
        'BASE_URL = os.environ["BASE_URL"]',
        'def test_kept_health():',
        '    r = httpx.get(f"{BASE_URL}/health", timeout=2.0)',
        '    assert r.status_code == 200',
        'def test_strict_rule_superseded_in_stage_2():',
        '    r = httpx.get(f"{BASE_URL}/items", timeout=2.0)',
        '    assert r.status_code == 409',
        'def test_implementation_stage_fixture(implementation_stage):',
        '    assert implementation_stage == 2',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(checksRoot, 'stage-2', 'test_stage_2.py'),
      [
        'import os, httpx',
        'BASE_URL = os.environ["BASE_URL"]',
        'def test_stage_2_relaxed_rule():',
        '    r = httpx.get(f"{BASE_URL}/items", timeout=2.0)',
        '    assert r.status_code == 200',
        '    assert r.json()["items"] == [1, 2]',
        '',
      ].join('\n'),
    );

    // 1. Without supersededNodeIdsByStage, Stage 1 fails on the superseded strict rule.
    const failRes = await runIsolatedServiceGate({
      stageDir,
      stage: 2,
      checksRootDir: checksRoot,
      healthTimeoutSec: 30,
      suiteTimeoutSec: 30,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.resultCode, 'TEST_FAILURE');
    assert.equal(failRes.suites[0].passed, false);
    assert.equal(failRes.suites[1].passed, true);

    // 2. Deselecting ONLY the superseded nodeid allows Stage 1 (with implementation_stage == 2) + Stage 2 to pass.
    const passRes = await runIsolatedServiceGate({
      stageDir,
      stage: 2,
      checksRootDir: checksRoot,
      supersededNodeIdsByStage: {
        1: ['test_stage_1.py::test_strict_rule_superseded_in_stage_2'],
      },
      healthTimeoutSec: 30,
      suiteTimeoutSec: 30,
    });
    assert.equal(passRes.ok, true, passRes.error || '');
    assert.equal(passRes.suites[0].passed, true);
    assert.equal(passRes.suites[1].passed, true);

    // 3. Guardrail: deselecting every test in an earlier suite must fail cleanly.
    const allDeselectedRes = await runIsolatedServiceGate({
      stageDir,
      stage: 2,
      checksRootDir: checksRoot,
      supersededNodeIdsByStage: {
        1: [
          'test_stage_1.py::test_kept_health',
          'test_stage_1.py::test_strict_rule_superseded_in_stage_2',
          'test_stage_1.py::test_implementation_stage_fixture',
        ],
      },
      healthTimeoutSec: 30,
      suiteTimeoutSec: 30,
    });
    assert.equal(allDeselectedRes.ok, false);
    assert.equal(allDeselectedRes.suites[0].passed, false);
    assertNoLeakedGateDockerResources();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
