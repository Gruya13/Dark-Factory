import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  initRunDirectories,
  prepareStageWorkspace,
  validateSubmissionHygiene,
  commitStageCandidate,
  sealStageToMain,
} from '../src/stage-workspace.mjs';
import { validateAuditorTestSuite } from '../src/code-quality-gate.mjs';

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

function cleanupTemp(tmpDir) {
  makeWritable(tmpDir);
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

function makeTempRun() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cq-test-'));
  return { tmpDir, ...initRunDirectories({ runRoot: tmpDir }) };
}

test('AST and runtime quality warnings detect mutable defaults, bare except, stale docstrings, oversized functions, missing Nagle/busy_timeout, and clear when fixed', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const s1 = prepareStageWorkspace({ resultDir, scratchDir, stage: 1 });
    fs.writeFileSync(path.join(s1.stageDir, 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python", "server.py"]\n');
    fs.writeFileSync(path.join(s1.stageDir, 'RUN.md'), '# Stage 1\nRun service on PORT 8080.\n');
    fs.writeFileSync(
      path.join(s1.stageDir, 'server.py'),
      [
        '"""Service server for Stage 1."""',
        'import os',
        'import sqlite3',
        'from http.server import BaseHTTPRequestHandler',
        'PORT = int(os.environ.get("PORT", 8080))',
        'HEALTH = "/health"',
        'class Handler(BaseHTTPRequestHandler):',
        '    protocol_version = "HTTP/1.1"',
        'def get_conn():',
        '    return sqlite3.connect(":memory:")',
      ].join('\n'),
    );
    const c1 = commitStageCandidate({ resultDir, scratchDir, stage: 1, message: 'Stage 1 ready' });
    sealStageToMain({ resultDir, scratchDir, stage: 1, commitSha: c1.commitSha });

    const s2 = prepareStageWorkspace({ resultDir, scratchDir, stage: 2 });
    fs.writeFileSync(path.join(s2.stageDir, 'RUN.md'), '# Stage 2\nRun Stage 2 service.\n');

    const fillerLines = Array.from({ length: 255 }, (_, i) => `    x += ${i % 5}`).join('\n');
    fs.writeFileSync(
      path.join(s2.stageDir, 'server.py'),
      [
        '"""Service server for Stage 1."""',
        'import os',
        'import sqlite3',
        'from http.server import BaseHTTPRequestHandler',
        'PORT = int(os.environ.get("PORT", 8080))',
        'HEALTH = "/health"',
        'class Handler(BaseHTTPRequestHandler):',
        '    protocol_version = "HTTP/1.1"',
        'def get_conn():',
        '    return sqlite3.connect("state.db")',
        'def add_item(bucket=[]):',
        '    try:',
        '        bucket.append(1)',
        '    except:',
        '        pass',
        'def giant_fn():',
        '    x = 0',
        fillerLines,
        '    return x',
      ].join('\n'),
    );

    const badCheck = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(badCheck.ok, true);
    const joined = badCheck.warnings.join('\n');
    assert.match(joined, /module docstring references Stage 1 instead of Stage 2/);
    assert.match(joined, /mutable default argument/);
    assert.match(joined, /bare 'except: pass'/);
    assert.match(joined, /spans \d+ lines \(> 250\)/);
    assert.match(joined, /without disable_nagle_algorithm = True/);
    assert.match(joined, /without configuring PRAGMA busy_timeout/);

    // Fix all 6 quality findings -> 0 warnings.
    fs.writeFileSync(
      path.join(s2.stageDir, 'server.py'),
      [
        '"""Service server for Stage 2."""',
        'import os',
        'import sqlite3',
        'from http.server import BaseHTTPRequestHandler',
        'PORT = int(os.environ.get("PORT", 8080))',
        'HEALTH = "/health"',
        'class Handler(BaseHTTPRequestHandler):',
        '    protocol_version = "HTTP/1.1"',
        '    disable_nagle_algorithm = True',
        'def get_conn():',
        '    conn = sqlite3.connect("state.db")',
        '    conn.execute("PRAGMA busy_timeout=5000;")',
        '    return conn',
        'def add_item(bucket=None):',
        '    bucket = [] if bucket is None else bucket',
        '    try:',
        '        bucket.append(1)',
        '    except ValueError:',
        '        return []',
        '    return bucket',
      ].join('\n'),
    );

    const fixedCheck = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(fixedCheck.ok, true);
    assert.deepEqual(fixedCheck.warnings, []);
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('UI HTML/JS checks warn on innerHTML, stale HTML title, and table without overflow-x, and clear when fixed', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const s1 = prepareStageWorkspace({ resultDir, scratchDir, stage: 1 });
    fs.writeFileSync(path.join(s1.stageDir, 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python", "server.py"]\n');
    fs.writeFileSync(path.join(s1.stageDir, 'RUN.md'), '# Stage 1\n');
    fs.writeFileSync(
      path.join(s1.stageDir, 'server.py'),
      'import os\nPORT = int(os.environ.get("PORT", 8080))\nHEALTH = "/health"\n',
    );
    const c1 = commitStageCandidate({ resultDir, scratchDir, stage: 1, message: 'Stage 1' });
    sealStageToMain({ resultDir, scratchDir, stage: 1, commitSha: c1.commitSha });

    const s2 = prepareStageWorkspace({ resultDir, scratchDir, stage: 2 });
    fs.writeFileSync(path.join(s2.stageDir, 'RUN.md'), '# Stage 2\n');
    fs.mkdirSync(path.join(s2.stageDir, 'static'), { recursive: true });
    fs.writeFileSync(
      path.join(s2.stageDir, 'static', 'index.html'),
      [
        '<!DOCTYPE html>',
        '<html><head><title>Dashboard Stage 1</title></head>',
        '<body><table><tr><th>ID</th></tr></table>',
        '<script>function render(el, v){ el.innerHTML = v; }</script>',
        '</body></html>',
      ].join('\n'),
    );

    const uiBad = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(uiBad.ok, true);
    const joined = uiBad.warnings.join('\n');
    assert.match(joined, /uses innerHTML\/outerHTML\/insertAdjacentHTML/);
    assert.match(joined, /<title> references Stage 1 instead of Stage 2/);
    assert.match(joined, /<table> without overflow-x/);

    fs.writeFileSync(
      path.join(s2.stageDir, 'static', 'index.html'),
      [
        '<!DOCTYPE html>',
        '<html><head><title>Dashboard Stage 2</title>',
        '<style>.wrap { overflow-x: auto; }</style></head>',
        '<body><div class="wrap"><table><tr><th>ID</th></tr></table></div>',
        '<script>function render(el, v){ el.textContent = v; }</script>',
        '</body></html>',
      ].join('\n'),
    );

    const uiGood = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(uiGood.ok, true);
    assert.deepEqual(uiGood.warnings, []);
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('validateSubmissionHygiene rejects gsk_ and nvapi- secrets and validateAuditorTestSuite enforces skip/xfail and deterministic RNG', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const s1 = prepareStageWorkspace({ resultDir, scratchDir, stage: 1 });
    fs.writeFileSync(path.join(s1.stageDir, 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python", "app.py"]\n');
    fs.writeFileSync(path.join(s1.stageDir, 'RUN.md'), '# Stage 1\n');
    fs.writeFileSync(
      path.join(s1.stageDir, 'app.py'),
      [
        'import os',
        'PORT = int(os.environ.get("PORT", 8080))',
        'HEALTH = "/health"',
        'GROQ_KEY = "gsk_' + 'abcdefghijklmnop1234"',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(s1.stageDir, 'nim.py'),
      'NIM_KEY = "nvapi-' + 'abcdefghijklmnop1234"\n',
    );
    const secCheck = validateSubmissionHygiene({
      worktreeDir: s1.builderWorktreeDir,
      stage: 1,
      baseCommitSha: s1.baseCommitSha,
    });
    assert.equal(secCheck.ok, false);
    const probs = secCheck.problems.join('\n');
    assert.match(probs, /groq-api-key/);
    assert.match(probs, /nvidia-api-key/);

    const suiteDir = path.join(tmpDir, 'auditor-checks');
    fs.mkdirSync(suiteDir, { recursive: true });
    const baseHeader = 'import os\nimport random\nimport pytest\nBASE_URL = os.environ["BASE_URL"]\n';

    fs.writeFileSync(
      path.join(suiteDir, 'test_stage_1.py'),
      `${baseHeader}@pytest.mark.skip(reason="flaky")\ndef test_one():\n    assert True\n    assert True\ndef test_two():\n    assert True\n`,
    );
    const resMarkSkip = validateAuditorTestSuite({
      sourceDir: suiteDir,
      sourcePyFiles: ['test_stage_1.py'],
      sourceTestFiles: ['test_stage_1.py'],
      stage: 1,
    });
    assert.equal(resMarkSkip.ok, false);
    assert.equal(resMarkSkip.earlyPayload.code, 'PRECONDITION_FAILED');
    assert.match(resMarkSkip.earlyPayload.error, /pytest\.skip/);

    fs.writeFileSync(
      path.join(suiteDir, 'test_stage_1.py'),
      `${baseHeader}def test_one():\n    pytest.xfail("not ready")\n    assert True\n    assert True\ndef test_two():\n    assert True\n`,
    );
    const resXfail = validateAuditorTestSuite({
      sourceDir: suiteDir,
      sourcePyFiles: ['test_stage_1.py'],
      sourceTestFiles: ['test_stage_1.py'],
      stage: 1,
    });
    assert.equal(resXfail.ok, false);
    assert.equal(resXfail.earlyPayload.code, 'PRECONDITION_FAILED');

    fs.writeFileSync(
      path.join(suiteDir, 'test_stage_1.py'),
      `${baseHeader}def test_one():\n    x = random.randint(1, 5)\n    assert x >= 1\n    assert x <= 5\ndef test_two():\n    assert True\n`,
    );
    const resUnseeded = validateAuditorTestSuite({
      sourceDir: suiteDir,
      sourcePyFiles: ['test_stage_1.py'],
      sourceTestFiles: ['test_stage_1.py'],
      stage: 1,
    });
    assert.equal(resUnseeded.ok, false);
    assert.equal(resUnseeded.earlyPayload.code, 'PRECONDITION_FAILED');
    assert.match(resUnseeded.earlyPayload.error, /unseeded global random\./);

    fs.writeFileSync(
      path.join(suiteDir, 'test_stage_1.py'),
      `${baseHeader}def test_one():\n    rng = random.Random(7)\n    x = rng.randint(1, 5)\n    assert x >= 1\n    assert x <= 5\ndef test_two():\n    assert True\n`,
    );
    const resSeeded = validateAuditorTestSuite({
      sourceDir: suiteDir,
      sourcePyFiles: ['test_stage_1.py'],
      sourceTestFiles: ['test_stage_1.py'],
      stage: 1,
    });
    assert.equal(resSeeded.ok, true);
  } finally {
    cleanupTemp(tmpDir);
  }
});
