import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleToolCall, parseConfig } from '../src/dark-factory-mcp.mjs';
import { createLlmProxyServer } from '../src/llm-proxy.mjs';
import { createSpecManifest } from '../src/spec-manifest.mjs';
import { initRunDirectories, prepareStageWorkspace, validateSubmissionHygiene } from '../src/stage-workspace.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const LAUNCH_SCRIPT = path.join(REPO_ROOT, 'scripts/launch-factory-run.sh');
const JUDGE_SCRIPT = path.join(REPO_ROOT, 'scripts/judge-verify.sh');

function makeTempDir(prefix = 'df-audit-') {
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

function okGateRunner(stage) {
  return async () => ({
    ok: true,
    resultCode: 'PASS',
    stage,
    networkIsolated: true,
    healthReadyMs: 50,
    suites: Array.from({ length: stage }, (_, idx) => ({
      stage: idx + 1,
      passed: true,
      exitCode: 0,
      durationMs: 25,
      timedOut: false,
    })),
    containerLogs: '',
    failurePhase: null,
    error: null,
  });
}

test('audit: withStageStateLock immediately reclaims lock owned by a dead PID without waiting 30s', async () => {
  const tmpDir = makeTempDir('df-deadlock-reclaim-');
  const runRoot = path.join(tmpDir, 'run');
  try {
    const dirs = initRunDirectories({ runRoot });
    const lockPath = path.join(dirs.scratchDir, 'stage-1-state.lock');
    // Write a guaranteed dead PID with fresh mtime.
    fs.writeFileSync(lockPath, '999999\n', 'utf8');

    const cfg = parseConfig(['--run-root', runRoot, '--strict-roles', '--allow-inline-spec'], {});
    const coord = { ...cfg, seatRole: 'coordinator' };
    const startedAt = Date.now();
    const res = await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\nGET /health\n' }, coord);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.ok, true);
    assert.ok(elapsedMs < 3000, `Expected immediate dead-PID lock reclaim, took ${elapsedMs}ms`);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audit: 5-stage run works end-to-end when --max-stages 5 is configured, while default max_stages=4 still rejects stage 5', async () => {
  const tmpDir = makeTempDir('df-5stages-');
  const runRoot = path.join(tmpDir, 'run');
  const specDir = path.join(tmpDir, 'specs');
  fs.mkdirSync(specDir, { recursive: true });
  for (let s = 1; s <= 5; s += 1) {
    fs.writeFileSync(path.join(specDir, `stage-${s}.md`), `# Stage ${s}\nSpec for stage ${s}\n`, 'utf8');
  }

  try {
    const dirs = initRunDirectories({ runRoot });
    const { manifestPath } = createSpecManifest({
      scratchDir: dirs.scratchDir,
      specDir,
      stages: [1, 2, 3, 4, 5],
      verificationMode: 'internal',
    });

    const defaultCfg = parseConfig(['--run-root', runRoot, '--strict-roles', '--spec-manifest', manifestPath], {});
    assert.equal(defaultCfg.maxStages, 4);
    const blocked5 = await callJson('dfmcp_prepare', { stage: 5 }, { ...defaultCfg, seatRole: 'coordinator' });
    assert.equal(blocked5.ok, false);
    assert.equal(blocked5.code, 'STAGE_OUT_OF_RANGE');

    const cfg5 = parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--max-stages', '5',
      '--spec-dir', specDir,
      '--spec-manifest', manifestPath,
    ], {});
    assert.equal(cfg5.maxStages, 5);

    for (let stage = 1; stage <= 5; stage += 1) {
      const coord = { ...cfg5, seatRole: 'coordinator' };
      const builder = { ...cfg5, seatRole: 'builder' };
      const auditor = { ...cfg5, seatRole: 'spec-auditor' };
      const verifier = { ...cfg5, seatRole: 'verifier', _isolatedGateRunner: okGateRunner(stage) };

      assert.equal((await callJson('dfmcp_prepare', { stage }, coord)).ok, true);
      await callJson('dfmcp_write_file', {
        stage,
        path: 'server.py',
        content: [
          'import os',
          'from http.server import BaseHTTPRequestHandler, HTTPServer',
          'PORT = int(os.environ.get("PORT", "8080"))',
          'class H(BaseHTTPRequestHandler):',
          '    def do_GET(self):',
          '        if self.path == "/health":',
          '            self.send_response(200); self.end_headers(); self.wfile.write(b\'{"status":"ok"}\'); return',
          '        self.send_response(404); self.end_headers()',
          `# marker s${stage}`,
          'HTTPServer(("0.0.0.0", PORT), H).serve_forever()',
          '',
        ].join('\n'),
      }, builder);
      if (stage === 1) {
        await callJson('dfmcp_write_file', { stage, path: 'Dockerfile', content: 'FROM python:3.12-alpine\nCMD ["python","server.py"]\n' }, builder);
        await callJson('dfmcp_write_file', { stage, path: 'RUN.md', content: '# Run\n' }, builder);
      }
      const c = await callJson('dfmcp_commit', { stage, summary: `s${stage}` }, builder);
      assert.equal(c.ok, true);

      await callJson('dfmcp_write_file', {
        stage,
        path: `test_stage_${stage}.py`,
        content: `import os, httpx\nBASE_URL = os.environ["BASE_URL"]\ndef test_h_${stage}():\n    r = httpx.get(f"{BASE_URL}/health"); assert r.status_code == 200; assert r.json()["status"] == "ok"\ndef test_404_${stage}():\n    r = httpx.get(f"{BASE_URL}/none"); assert r.status_code == 404\n`,
      }, auditor);
      const t = await callJson('dfmcp_register_tests', { stage, clauses_count: 2 }, auditor);
      assert.equal(t.ok, true);

      const v = await callJson('dfmcp_verify', { stage, commit_sha: c.commit_sha, spec_tests_sha256: t.spec_tests_sha256 }, verifier);
      assert.equal(v.ok, true);

      const s = await callJson('dfmcp_seal', { stage, commit_sha: c.commit_sha, spec_tests_sha256: t.spec_tests_sha256 }, verifier);
      assert.equal(s.ok, true);
    }

    const finalStatus = await callJson('dfmcp_status', {}, { ...cfg5, seatRole: 'coordinator' });
    assert.equal(finalStatus.run_complete, true);
    assert.equal(finalStatus.stage, 5);
    assert.equal(finalStatus.artifacts.sealed_tag, 'stage-5-green');
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audit: validateSubmissionHygiene accepts Dockerfile-only PORT and modular "health" route without false positives', () => {
  const tmpDir = makeTempDir('df-hygiene-flex-');
  const runRoot = path.join(tmpDir, 'run');
  try {
    const dirs = initRunDirectories({ runRoot });
    const ws = prepareStageWorkspace({ resultDir: dirs.resultDir, scratchDir: dirs.scratchDir, stage: 1 });
    fs.writeFileSync(
      path.join(ws.stageDir, 'Dockerfile'),
      'FROM python:3.12-alpine\nENV PORT=8080\nCMD ["sh", "-c", "python -m server --port ${PORT}"]\n',
      'utf8',
    );
    fs.writeFileSync(path.join(ws.stageDir, 'RUN.md'), '# Run\n', 'utf8');
    fs.writeFileSync(
      path.join(ws.stageDir, 'server.py'),
      'import sys\nROUTES = {"health": lambda: {"status": "ok"}}\nprint(sys.argv)\n',
      'utf8',
    );

    const res = validateSubmissionHygiene({
      worktreeDir: ws.builderWorktreeDir,
      stage: 1,
      baseCommitSha: ws.baseCommitSha,
    });
    assert.equal(res.ok, true, `Unexpected hygiene problems: ${res.problems.join('; ')}`);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audit: llm-proxy POST /admin/usage-log switches active usageLogPath cleanly and reports it on GET /health', async () => {
  const tmpDir = makeTempDir('df-proxy-usagelog-');
  const logA = path.join(tmpDir, 'run-a/scratch/logs/llm-usage.jsonl');
  const logB = path.join(tmpDir, 'run-b/scratch/logs/llm-usage.jsonl');
  const proxy = createLlmProxyServer({
    config: { models: { 'deepseek-flash': { primary: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm' } } } },
    usageLogPath: logA,
    host: '127.0.0.1',
    port: 0,
  });

  const port = await proxy.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const h1 = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(h1.usageLogPath, path.resolve(logA));

    const bad = await fetch(`${baseUrl}/admin/usage-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usageLogPath: '/tmp/not-jsonl.txt' }),
    });
    assert.equal(bad.status, 400);

    const switched = await fetch(`${baseUrl}/admin/usage-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usageLogPath: logB }),
    });
    assert.equal(switched.status, 200);
    const body = await switched.json();
    assert.equal(body.ok, true);
    assert.equal(body.usageLogPath, path.resolve(logB));
    assert.equal(fs.existsSync(path.dirname(logB)), true);

    const h2 = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(h2.usageLogPath, path.resolve(logB));
  } finally {
    await proxy.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audit: judge-verify.sh accepts --harness-root and --harness-python flags, and launch-factory-run.sh supports 5 stages cleanly', () => {
  const tmpDir = makeTempDir('df-scripts-audit-');
  const unique = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const runId = `test-5stage-${unique}`;
  const runRoot = path.join(REPO_ROOT, 'runs', runId);
  try {
    const judgeHelp = execFileSync(JUDGE_SCRIPT, ['--help'], { encoding: 'utf8' });
    assert.match(judgeHelp, /--harness-root/);
    assert.match(judgeHelp, /--harness-python/);

    const specDir = path.join(tmpDir, 'specs5');
    fs.mkdirSync(specDir, { recursive: true });
    for (let s = 1; s <= 5; s += 1) {
      fs.writeFileSync(path.join(specDir, `stage-${s}.md`), `# Stage ${s}\nSpec ${s}\n`, 'utf8');
    }
    const agyHome = path.join(tmpDir, 'agy5');
    const codexHome = path.join(tmpDir, 'codex5');
    const chatgptHome = path.join(tmpDir, 'chatgpt5');

    const res = spawnSync('bash', [
      LAUNCH_SCRIPT,
      '--dry-run',
      '--preset', '3-frontier',
      '--run-id', runId,
      '--track', '',
      '--spec-dir', specDir,
      '--stages', '1 2 3 4 5',
      '--agy-gemini-dir', agyHome,
      '--codex-home', codexHome,
      '--chatgpt-codex-home', chatgptHome,
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /DRY_RUN_OK/);

    const agyCfg = JSON.parse(fs.readFileSync(path.join(agyHome, 'config', 'mcp_config.json'), 'utf8'));
    const args = agyCfg.mcpServers.factory.args;
    assert.equal(args[args.indexOf('--max-stages') + 1], '5');
    const manifest = JSON.parse(fs.readFileSync(path.join(runRoot, 'scratch/specs/manifest.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest.stages).sort(), ['1', '2', '3', '4', '5']);

    // Verify no stale task-specs shell instruction exists in launch-factory-run.sh anymore.
    const launchSrc = fs.readFileSync(LAUNCH_SCRIPT, 'utf8');
    assert.doesNotMatch(launchSrc, /\.\/task-specs\/stage-N\.md/);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    makeWritable(runRoot);
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});
