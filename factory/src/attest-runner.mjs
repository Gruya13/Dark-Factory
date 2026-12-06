import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { distillFailureLogs } from './log-distiller.mjs';

function makeWritableRecursive(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.chmodSync(targetPath, 0o755);
    for (const entry of fs.readdirSync(targetPath)) {
      makeWritableRecursive(path.join(targetPath, entry));
    }
  } else if (stat.isFile()) {
    fs.chmodSync(targetPath, (stat.mode & 0o111) !== 0 ? 0o755 : 0o644);
  }
}

function runSingleCommand(argv, { cwd, timeoutMs = 120_000, env } = {}) {
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string')) {
    throw new Error('Command must be a non-empty string[] argv array');
  }
  const [bin, ...args] = argv;
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(bin, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs)
      : null;

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({
        argv,
        exitCode: 127,
        passed: false,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
      });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      const exitCode = timedOut ? 124 : (code ?? 1);
      resolve({
        argv,
        exitCode,
        passed: !timedOut && exitCode === 0,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
      });
    });
  });
}

/**
 * Independently attest a frozen git `commitSha` in a clean detached worktree.
 * Never compares raw stdout SHA-256 (avoids brittle timing mismatches) and always
 * accepts explicit `string[]` argv arrays (never `split(/\s+/)`).
 */
export async function runCommitAttestation({
  repoDir,
  commitSha,
  commands,
  subDir = '',
  timeoutMs = 120_000,
  maxDistilledLines = 25,
  env = null,
}) {
  if (!repoDir || !commitSha) {
    throw new Error('repoDir and commitSha are required');
  }
  if (!Array.isArray(commands) || commands.length === 0) {
    throw new Error('commands must be a non-empty array of string[] argv arrays');
  }

  const absRepo = path.resolve(repoDir);
  const resolvedSha = execFileSync('git', ['-C', absRepo, 'rev-parse', '--verify', `${commitSha}^{commit}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  const tempWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'df-attest-'));
  const startedAt = Date.now();
  const results = [];

  try {
    execFileSync('git', ['-C', absRepo, 'worktree', 'add', '--detach', tempWorktree, resolvedSha], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const execCwd = subDir ? path.join(tempWorktree, subDir) : tempWorktree;
    if (!fs.existsSync(execCwd) || !fs.statSync(execCwd).isDirectory()) {
      throw new Error(`Attestation subDir does not exist in commit ${resolvedSha}: ${subDir}`);
    }

    for (const argv of commands) {
      const res = await runSingleCommand(argv, { cwd: execCwd, timeoutMs, env });
      results.push(res);
      if (!res.passed) {
        break;
      }
    }

    const passed = results.length === commands.length && results.every((r) => r.passed);
    const failedStep = results.find((r) => !r.passed) || null;
    const distilledFailure = failedStep
      ? distillFailureLogs({
        text: `${failedStep.stdout}\n${failedStep.stderr}`,
        maxLines: maxDistilledLines,
      })
      : '';

    const attestationId = crypto
      .createHash('sha256')
      .update(`${resolvedSha}:${JSON.stringify(commands)}:${passed}`)
      .digest('hex')
      .slice(0, 16);

    return {
      ok: passed,
      attestationId,
      commitSha: resolvedSha,
      durationMs: Date.now() - startedAt,
      results,
      distilledFailure,
    };
  } finally {
    makeWritableRecursive(tempWorktree);
    try {
      execFileSync('git', ['-C', absRepo, 'worktree', 'remove', '--force', tempWorktree], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    } catch {
      // Fallback cleanup below.
    }
    fs.rmSync(tempWorktree, { recursive: true, force: true });
    try {
      execFileSync('git', ['-C', absRepo, 'worktree', 'prune'], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    } catch {
      // Ignore prune errors.
    }
  }
}
