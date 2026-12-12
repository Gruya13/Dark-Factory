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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ws-test-'));
  return { tmpDir, ...initRunDirectories({ runRoot: tmpDir }) };
}

function makeScaffoldWithNestedGit(baseDir) {
  const scaffoldDir = path.join(baseDir, 'scaffold-src');
  fs.mkdirSync(path.join(scaffoldDir, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(scaffoldDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(scaffoldDir, 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python", "app.py"]\n');
  fs.writeFileSync(path.join(scaffoldDir, 'RUN.md'), '# Run\ndocker build -t app .\n');
  fs.writeFileSync(path.join(scaffoldDir, 'app.py'), 'import os\nPORT = int(os.environ.get("PORT", 8080))\nHEALTH = "/health"\nprint("hello", PORT, HEALTH)\n');
  fs.writeFileSync(path.join(scaffoldDir, 'entrypoint.sh'), '#!/bin/sh\necho hi\n');
  fs.chmodSync(path.join(scaffoldDir, 'entrypoint.sh'), 0o755);
  return scaffoldDir;
}

test('Stage 1 copy strips nested .git, commits cleanly, and seals with merge --no-ff', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const scaffoldDir = makeScaffoldWithNestedGit(tmpDir);
    const prep = prepareStageWorkspace({ resultDir, scratchDir, stage: 1, scaffoldDir });

    assert.equal(prep.stage, 1);
    assert.ok(fs.existsSync(path.join(prep.stageDir, 'Dockerfile')));
    assert.ok(!fs.existsSync(path.join(prep.stageDir, '.git')));
    assert.ok(fs.existsSync(path.join(prep.auditorDir, 'checks')));
    // Spec-Auditor dir must not contain Builder source code.
    assert.ok(!fs.existsSync(path.join(prep.auditorDir, 'app.py')));

    fs.writeFileSync(path.join(prep.stageDir, 'app.py'), 'import os\nPORT = int(os.environ.get("PORT", 8080))\nHEALTH = "/health"\nprint("stage-1-ready", PORT, HEALTH)\n');

    const committed = commitStageCandidate({
      resultDir,
      scratchDir,
      stage: 1,
      message: 'Implement Stage 1',
    });
    assert.match(committed.commitSha, /^[0-9a-f]{40}$/);
    assert.ok(committed.changedFiles.includes('stage-1/app.py'));

    // Verify no 160000 gitlink in tree.
    const lsTree = execFileSync('git', ['-C', resultDir, 'ls-tree', '-r', committed.commitSha, '--', 'stage-1'], {
      encoding: 'utf8',
    });
    assert.ok(!lsTree.includes('160000 '));

    const sealed = sealStageToMain({ resultDir, scratchDir, stage: 1, commitSha: committed.commitSha });
    assert.equal(sealed.tag, 'stage-1-green');
    assert.ok(fs.existsSync(path.join(resultDir, 'stage-1', 'app.py')));
    assert.ok(!fs.existsSync(prep.builderWorktreeDir));
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('Stage 2 carry-forward locks stage-1 read-only, preserves +x bits, and retains full history', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const scaffoldDir = makeScaffoldWithNestedGit(tmpDir);
    const s1 = prepareStageWorkspace({ resultDir, scratchDir, stage: 1, scaffoldDir });
    const c1 = commitStageCandidate({ resultDir, scratchDir, stage: 1, message: 'Stage 1 green' });
    sealStageToMain({ resultDir, scratchDir, stage: 1, commitSha: c1.commitSha });

    const s2 = prepareStageWorkspace({ resultDir, scratchDir, stage: 2 });
    assert.ok(fs.existsSync(path.join(s2.stageDir, 'Dockerfile')));
    assert.ok(fs.existsSync(path.join(s2.stageDir, 'app.py')));

    // Locked stage-1 directory & file must remain read-only while preserving +x without git diff.
    const lockedApp = path.join(s2.builderWorktreeDir, 'stage-1', 'app.py');
    const lockedExec = path.join(s2.builderWorktreeDir, 'stage-1', 'entrypoint.sh');
    assert.equal(fs.statSync(lockedExec).mode & 0o111, 0o111);
    const statusStage1 = execFileSync('git', ['-C', s2.builderWorktreeDir, 'status', '--porcelain', '--', 'stage-1'], {
      encoding: 'utf8',
    });
    assert.equal(statusStage1.trim(), '');

    // Modifying locked stage-1 fails when running as non-root (skip check if running as uid 0).
    if (process.getuid && process.getuid() !== 0) {
      assert.throws(() => fs.writeFileSync(lockedApp, 'tamper'), /EACCES|EPERM/);
    }

    // Two sequential candidate commits on stage-2 must both survive after seal (no rebase/squash).
    fs.writeFileSync(path.join(s2.stageDir, 'app.py'), 'import os\nPORT = int(os.environ.get("PORT", 8080))\nHEALTH = "/health"\nprint("stage-2-v1", PORT, HEALTH)\n');
    const c2a = commitStageCandidate({ resultDir, scratchDir, stage: 2, message: 'Stage 2 attempt 1' });

    fs.writeFileSync(path.join(s2.stageDir, 'app.py'), 'import os\nPORT = int(os.environ.get("PORT", 8080))\nHEALTH = "/health"\nprint("stage-2-v2", PORT, HEALTH)\n');
    const c2b = commitStageCandidate({ resultDir, scratchDir, stage: 2, message: 'Stage 2 attempt 2' });

    sealStageToMain({ resultDir, scratchDir, stage: 2, commitSha: c2b.commitSha });
    const logHashes = execFileSync('git', ['-C', resultDir, 'log', '--format=%H', 'main'], {
      encoding: 'utf8',
    }).trim().split('\n');
    assert.ok(logHashes.includes(c2a.commitSha));
    assert.ok(logHashes.includes(c2b.commitSha));
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('prepareStageWorkspace fails with PRECONDITION_FAILED when stage-(N-1) is absent', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    assert.throws(
      () => prepareStageWorkspace({ resultDir, scratchDir, stage: 2 }),
      /PRECONDITION_FAILED/,
    );
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('validateSubmissionHygiene rejects forbidden artifacts, out-of-stage edits, symlinks, and secrets', () => {
  const { tmpDir, resultDir, scratchDir } = makeTempRun();
  try {
    const scaffoldDir = makeScaffoldWithNestedGit(tmpDir);
    const s1 = prepareStageWorkspace({ resultDir, scratchDir, stage: 1, scaffoldDir });

    // Inject forbidden artifact, out-of-stage edit, symlink, and leaked credential shapes.
    fs.writeFileSync(path.join(s1.builderWorktreeDir, 'MEMORY.md'), 'internal memory\n');
    fs.writeFileSync(path.join(s1.builderWorktreeDir, 'README.md'), 'outside stage-1\n');
    fs.symlinkSync('app.py', path.join(s1.stageDir, 'app-link.py'));
    fs.writeFileSync(path.join(s1.stageDir, 'leak.py'), 'TOKEN = "sk-' + '1234567890abcdef1234"\n');
    fs.writeFileSync(path.join(s1.stageDir, '.env'), 'API_KEY=secret123\n');

    const res = validateSubmissionHygiene({
      worktreeDir: s1.builderWorktreeDir,
      stage: 1,
      baseCommitSha: s1.baseCommitSha,
    });
    assert.equal(res.ok, false);
    const joined = res.problems.join('\n');
    assert.match(joined, /MEMORY\.md/);
    assert.match(joined, /README\.md/);
    assert.match(joined, /Symlink/);
    assert.match(joined, /api-key/);
    assert.match(joined, /env-assignment/);

    assert.throws(
      () => commitStageCandidate({ resultDir, scratchDir, stage: 1, message: 'Should fail' }),
      /FORBIDDEN_PATH_MODIFICATION|SUBMISSION_HYGIENE_FAILED/,
    );
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('validateSubmissionHygiene rejects empty Dockerfile, invalid Dockerfile without FROM, and empty RUN.md', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ws-empty-'));
  try {
    const runRoot = path.join(tmpDir, 'run');
    const { resultDir, scratchDir } = initRunDirectories({ runRoot });
    const prep = prepareStageWorkspace({ resultDir, scratchDir, stage: 1 });

    // Empty touch files must be rejected.
    fs.writeFileSync(path.join(prep.stageDir, 'Dockerfile'), '');
    fs.writeFileSync(path.join(prep.stageDir, 'RUN.md'), '   \n');
    const emptyCheck = validateSubmissionHygiene({
      worktreeDir: prep.builderWorktreeDir,
      stage: 1,
      baseCommitSha: prep.baseCommitSha,
    });
    assert.equal(emptyCheck.ok, false);
    assert.match(emptyCheck.problems.join('\n'), /Dockerfile is empty/);
    assert.match(emptyCheck.problems.join('\n'), /RUN\.md is empty/);

    // Dockerfile without FROM must be rejected.
    fs.writeFileSync(path.join(prep.stageDir, 'Dockerfile'), '# placeholder only\n');
    fs.writeFileSync(path.join(prep.stageDir, 'RUN.md'), '# Run\npython app.py\n');
    const noFromCheck = validateSubmissionHygiene({
      worktreeDir: prep.builderWorktreeDir,
      stage: 1,
      baseCommitSha: prep.baseCommitSha,
    });
    assert.equal(noFromCheck.ok, false);
    assert.match(noFromCheck.problems.join('\n'), /Dockerfile must contain a valid FROM instruction/);

    // Missing /health or PORT in source files must be rejected immediately (XP shift-left guard).
    fs.writeFileSync(path.join(prep.stageDir, 'Dockerfile'), 'FROM python:3.12-alpine\nCMD ["python", "server.py"]\n');
    fs.writeFileSync(path.join(prep.stageDir, 'server.py'), 'print("Hello, World!")\n');
    const missingContract = validateSubmissionHygiene({
      worktreeDir: prep.builderWorktreeDir,
      stage: 1,
      baseCommitSha: prep.baseCommitSha,
    });
    assert.equal(missingContract.ok, false);
    assert.match(missingContract.problems.join('\n'), /required \/health endpoint/);
    assert.match(missingContract.problems.join('\n'), /PORT environment variable/);
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('pre-commit hook blocks direct git commit while commitStageCandidate succeeds, and extensionless shebang scripts pass hygiene', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ws-hook-'));
  try {
    const runRoot = path.join(tmpDir, 'run');
    const { resultDir, scratchDir } = initRunDirectories({ runRoot });
    const prep = prepareStageWorkspace({ resultDir, scratchDir, stage: 1 });

    fs.writeFileSync(path.join(prep.stageDir, 'Dockerfile'), 'FROM python:3.12-alpine\nWORKDIR /app\nCOPY . .\nCMD ["./server"]\n');
    fs.writeFileSync(path.join(prep.stageDir, 'RUN.md'), '# Run\n`./server` on `$PORT`\n');
    fs.writeFileSync(
      path.join(prep.stageDir, 'server'),
      '#!/usr/bin/env python3\nimport os\n# /health and PORT binding\nport = int(os.environ.get("PORT", "8080"))\n',
      { mode: 0o755 },
    );

    const hygiene = validateSubmissionHygiene({
      worktreeDir: prep.builderWorktreeDir,
      stage: 1,
      baseCommitSha: prep.baseCommitSha,
    });
    assert.equal(hygiene.ok, true, `Unexpected hygiene problems: ${hygiene.problems.join(', ')}`);

    execFileSync('git', ['-C', prep.builderWorktreeDir, 'add', '--all', '--', 'stage-1']);
    assert.throws(
      () => execFileSync('git', ['-C', prep.builderWorktreeDir, 'commit', '-m', 'direct bypass'], { stdio: ['ignore', 'pipe', 'pipe'] }),
      /Direct git commit is blocked/,
    );

    const committed = commitStageCandidate({
      resultDir,
      scratchDir,
      stage: 1,
      message: 'Via commitStageCandidate',
    });
    assert.match(committed.commitSha, /^[0-9a-f]{40}$/);
  } finally {
    cleanupTemp(tmpDir);
  }
});
