import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

function cleanupTemp(tmpDir) {
  makeWritable(tmpDir);
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

function makeTempRun() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-hq-test-'));
  return { tmpDir, ...initRunDirectories({ runRoot: tmpDir }) };
}

function writeBasicStage1(stageDir, runMdText = '# Stage 1\nRun service on PORT 8080.\n') {
  fs.writeFileSync(path.join(stageDir, 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python", "app.py"]\n');
  fs.writeFileSync(path.join(stageDir, 'RUN.md'), runMdText);
  fs.writeFileSync(
    path.join(stageDir, 'app.py'),
    'import os\nPORT = int(os.environ.get("PORT", 8080))\nHEALTH = "/health"\n',
  );
}

test('stale Stage 1 RUN.md emits non-blocking warning on Stage 2+ and no warning on Stage 1 or updated Stage 2 RUN.md', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const s1 = prepareStageWorkspace({ resultDir, scratchDir, stage: 1 });
    writeBasicStage1(s1.stageDir, '# Stage 1\nBuild and run Stage 1 service.\n');

    const h1 = validateSubmissionHygiene({
      worktreeDir: s1.builderWorktreeDir,
      stage: 1,
      baseCommitSha: s1.baseCommitSha,
    });
    assert.equal(h1.ok, true);
    assert.deepEqual(h1.warnings, []);

    const c1 = commitStageCandidate({ resultDir, scratchDir, stage: 1, message: 'Stage 1 ready' });
    assert.deepEqual(c1.warnings, []);
    sealStageToMain({ resultDir, scratchDir, stage: 1, commitSha: c1.commitSha });

    const s2 = prepareStageWorkspace({ resultDir, scratchDir, stage: 2 });
    // Inherited RUN.md still says Stage 1 without mentioning Stage 2.
    const h2Stale = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(h2Stale.ok, true);
    assert.deepEqual(h2Stale.problems, []);
    assert.equal(h2Stale.warnings.length, 1);
    assert.equal(
      h2Stale.warnings[0],
      'stage-2/RUN.md references Stage 1 instead of Stage 2; update RUN.md for Stage 2.',
    );

    // Updating RUN.md to mention Stage 2 (even alongside Stage 1) clears the warning.
    fs.writeFileSync(
      path.join(s2.stageDir, 'RUN.md'),
      '# Stage 2\nCarries forward Stage 1 endpoints and adds Stage 2 features.\n',
    );
    const h2Fresh = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(h2Fresh.ok, true);
    assert.deepEqual(h2Fresh.warnings, []);
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('application source file > 1500 lines emits non-blocking warning on Stage 2+ and none at <= 1500 lines', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const s1 = prepareStageWorkspace({ resultDir, scratchDir, stage: 1 });
    writeBasicStage1(s1.stageDir);
    const c1 = commitStageCandidate({ resultDir, scratchDir, stage: 1, message: 'Stage 1 ready' });
    sealStageToMain({ resultDir, scratchDir, stage: 1, commitSha: c1.commitSha });

    const s2 = prepareStageWorkspace({ resultDir, scratchDir, stage: 2 });
    fs.writeFileSync(path.join(s2.stageDir, 'RUN.md'), '# Stage 2\nRun Stage 2 service.\n');

    // Exactly 1500 lines -> no warning.
    const lines1500 = Array.from({ length: 1500 }, (_, i) => `# line ${i + 1}`).join('\n');
    fs.writeFileSync(path.join(s2.stageDir, 'module.py'), lines1500);
    // Large .md and SKIP_SCAN_DIRS files must NOT trigger source line-count warnings.
    const lines1600 = Array.from({ length: 1600 }, (_, i) => `line ${i + 1}`).join('\n');
    fs.writeFileSync(path.join(s2.stageDir, 'NOTES.md'), lines1600);
    fs.mkdirSync(path.join(s2.stageDir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(s2.stageDir, 'node_modules', 'vendor.js'), lines1600);

    const hAtLimit = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(hAtLimit.ok, true);
    assert.deepEqual(hAtLimit.warnings, []);

    // 1501 lines -> non-blocking warning.
    const lines1501 = Array.from({ length: 1501 }, (_, i) => `# line ${i + 1}`).join('\n');
    fs.writeFileSync(path.join(s2.stageDir, 'module.py'), lines1501);
    const hOverLimit = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(hOverLimit.ok, true);
    assert.deepEqual(hOverLimit.problems, []);
    assert.equal(hOverLimit.warnings.length, 1);
    assert.equal(
      hOverLimit.warnings[0],
      'stage-2/module.py has 1501 lines (> 1500); consider splitting into cohesive modules for maintainability.',
    );

    // Extensionless shebang script > 1500 lines also emits warning.
    fs.writeFileSync(path.join(s2.stageDir, 'module.py'), lines1500);
    fs.writeFileSync(
      path.join(s2.stageDir, 'worker'),
      `#!/usr/bin/env python3\n${lines1500}`,
      { mode: 0o755 },
    );
    const hShebang = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(hShebang.ok, true);
    assert.equal(hShebang.warnings.length, 1);
    assert.equal(
      hShebang.warnings[0],
      'stage-2/worker has 1501 lines (> 1500); consider splitting into cohesive modules for maintainability.',
    );
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('commitStageCandidate returns warnings on Stage 2 when RUN.md still references Stage 1', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const s1 = prepareStageWorkspace({ resultDir, scratchDir, stage: 1 });
    writeBasicStage1(s1.stageDir, '# Stage 1\nRun instructions for Stage 1.\n');
    const c1 = commitStageCandidate({ resultDir, scratchDir, stage: 1, message: 'Stage 1 ready' });
    sealStageToMain({ resultDir, scratchDir, stage: 1, commitSha: c1.commitSha });

    const s2 = prepareStageWorkspace({ resultDir, scratchDir, stage: 2 });
    fs.writeFileSync(
      path.join(s2.stageDir, 'app.py'),
      'import os\nPORT = int(os.environ.get("PORT", 8080))\nHEALTH = "/health"\nSTAGE = 2\n',
    );
    const c2 = commitStageCandidate({ resultDir, scratchDir, stage: 2, message: 'Stage 2 with stale RUN.md' });
    assert.match(c2.commitSha, /^[0-9a-f]{40}$/);
    assert.ok(Array.isArray(c2.warnings));
    assert.equal(c2.warnings.length, 1);
    assert.equal(
      c2.warnings[0],
      'stage-2/RUN.md references Stage 1 instead of Stage 2; update RUN.md for Stage 2.',
    );
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('launch-factory-run.sh --dry-run configures --require-verifier-spec-read in codex-home/config.toml', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-launch-spec-read-'));
  const runId = `test-spec-read-${Date.now()}`;
  const runRoot = path.join(REPO_ROOT, 'runs', runId);
  const codexHome = path.join(tmpDir, 'codex-home');

  try {
    const out = execFileSync(
      LAUNCH_SCRIPT,
      [
        '--run-id', runId,
        '--track', 'toy',
        '--codex-home', codexHome,
        '--model-a', 'qwen2.5-14b',
        '--model-b', 'qwen2.5-7b',
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    assert.match(out, /DRY_RUN_OK/);
    const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    assert.match(cfg, /"--require-verifier-spec-read"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test('commitStageCandidate and prepareStageWorkspace strip __pycache__, .pytest_cache, and .pyc/.pyo bytecode artifacts while preserving symlink rejection', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const s1 = prepareStageWorkspace({ resultDir, scratchDir, stage: 1 });
    writeBasicStage1(s1.stageDir, '# Stage 1\nBuild and run Stage 1 service.\n');

    fs.mkdirSync(path.join(s1.stageDir, '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(s1.stageDir, '__pycache__', 'app.cpython-314.pyc'), 'bytecode');
    fs.mkdirSync(path.join(s1.stageDir, '.pytest_cache', 'v', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(s1.stageDir, '.pytest_cache', 'v', 'cache', 'nodeids'), '[]');
    fs.writeFileSync(path.join(s1.stageDir, 'helper.pyc'), 'bytecode');

    const c1 = commitStageCandidate({ resultDir, scratchDir, stage: 1, message: 'Stage 1 strips transient bytecode' });
    assert.match(c1.commitSha, /^[0-9a-f]{40}$/);

    const treeEntries = execFileSync('git', ['-C', resultDir, 'ls-tree', '-r', '--name-only', c1.commitSha, '--', 'stage-1'], {
      encoding: 'utf8',
    });
    assert.doesNotMatch(treeEntries, /__pycache__|\.pytest_cache|\.pyc|\.pyo/);
    assert.equal(fs.existsSync(path.join(s1.stageDir, '__pycache__')), false);
    assert.equal(fs.existsSync(path.join(s1.stageDir, '.pytest_cache')), false);
    assert.equal(fs.existsSync(path.join(s1.stageDir, 'helper.pyc')), false);

    const sealed1 = sealStageToMain({ resultDir, scratchDir, stage: 1, commitSha: c1.commitSha });
    assert.equal(sealed1.tag, 'stage-1-green');

    const s2 = prepareStageWorkspace({ resultDir, scratchDir, stage: 2 });
    fs.symlinkSync('app.py', path.join(s2.stageDir, 'evil.pyc'));
    const h2 = validateSubmissionHygiene({
      worktreeDir: s2.builderWorktreeDir,
      stage: 2,
      baseCommitSha: s2.baseCommitSha,
    });
    assert.equal(h2.ok, false);
    assert.match(h2.problems.join('\n'), /Symlink is forbidden inside stage-2\/: stage-2\/evil\.pyc/);
    assert.throws(
      () => commitStageCandidate({ resultDir, scratchDir, stage: 2, message: 'Should reject symlink evil.pyc' }),
      /SUBMISSION_HYGIENE_FAILED/,
    );
  } finally {
    cleanupTemp(tmpDir);
  }
});
