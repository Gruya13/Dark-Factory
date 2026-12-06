import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runCommitAttestation } from '../src/attest-runner.mjs';
import { resetMemory, readMemory, appendStageMemory } from '../src/memory-channel.mjs';

test('runCommitAttestation verifies frozen commitSha in detached worktree with argv arrays and ignores uncommitted edits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-attest-test-'));
  try {
    execFileSync('git', ['-C', tmpDir, 'init', '-b', 'main']);
    execFileSync('git', ['-C', tmpDir, 'config', 'user.name', 'tester']);
    execFileSync('git', ['-C', tmpDir, 'config', 'user.email', 'tester@local']);
    execFileSync('git', ['-C', tmpDir, 'config', 'commit.gpgsign', 'false']);

    fs.mkdirSync(path.join(tmpDir, 'stage-1'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'stage-1', 'check.mjs'), 'console.log("ok", Date.now());\n');
    execFileSync('git', ['-C', tmpDir, 'add', '.']);
    execFileSync('git', ['-C', tmpDir, 'commit', '-m', 'stage-1 green']);
    const sha = execFileSync('git', ['-C', tmpDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // Mutate working tree after commit — attestation must run against the frozen commit, not dirty files.
    fs.writeFileSync(path.join(tmpDir, 'stage-1', 'check.mjs'), 'process.exit(1);\n');

    const okRes = await runCommitAttestation({
      repoDir: tmpDir,
      commitSha: sha,
      subDir: 'stage-1',
      commands: [
        [process.execPath, 'check.mjs'],
        [process.execPath, '-e', 'console.log("arg with spaces ok")'],
      ],
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.commitSha, sha);
    assert.equal(okRes.results.length, 2);

    const failRes = await runCommitAttestation({
      repoDir: tmpDir,
      commitSha: sha,
      subDir: 'stage-1',
      commands: [
        [process.execPath, '-e', 'console.error("AssertionError: expected 200 got 500"); process.exit(1)'],
      ],
    });
    assert.equal(failRes.ok, false);
    assert.match(failRes.distilledFailure, /AssertionError/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('memory-channel writes atomically, preserves paths with /san/, and replaces duplicate stage entries cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mem-test-'));
  try {
    resetMemory(tmpDir);
    appendStageMemory({
      scratchDir: tmpDir,
      stage: 1,
      commitSha: '1111111111111111111111111111111111111111',
      tag: 'stage-1-green',
      conventions: ['Port bound via PORT env', 'Path /san/health allowed without false-positive rejection'],
      notes: 'Initial seal',
    });
    appendStageMemory({
      scratchDir: tmpDir,
      stage: 2,
      commitSha: '2222222222222222222222222222222222222222',
      conventions: ['WAL mode SQLite'],
    });
    // Replace stage 1 cleanly.
    appendStageMemory({
      scratchDir: tmpDir,
      stage: 1,
      commitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      conventions: ['Updated stage 1 convention'],
    });

    const mem = readMemory(tmpDir);
    assert.equal(mem.entries.length, 2);
    assert.equal(mem.entries[0].commitSha, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.match(mem.markdown, /Updated stage 1 convention/);
    assert.match(mem.markdown, /WAL mode SQLite/);
    // Ensure no leftover .tmp files exist.
    const leftoverTmp = fs.readdirSync(tmpDir).filter((f) => f.includes('.tmp-'));
    assert.equal(leftoverTmp.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
