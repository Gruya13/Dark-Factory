import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectCodeQualityWarnings } from './code-quality-gate.mjs';

const FORBIDDEN_INTERNAL_NAMES = new Set([
  'MEMORY.md',
  'manifest.md',
  'llm-usage.jsonl',
  'upstreams.json',
  'metrics.json',
  'checks',
]);

const SKIP_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'dist',
]);

const TEXT_SUFFIXES = new Set([
  '.md', '.py', '.txt', '.json', '.jsonl', '.yml', '.yaml', '.toml',
  '.env', '.cfg', '.ini', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.sh', '.bash', '.go', '.rb', '.rs', '.java', '.kt', '.c', '.cc', '.cpp',
  '.h', '.hpp', '.php', '.ex', '.exs', '.zig', '.cs', '.lua', '.pl',
]);

const SOURCE_SUFFIXES = new Set([
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.go', '.rs', '.java', '.kt', '.rb', '.sh', '.bash',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.php', '.ex', '.exs',
  '.zig', '.cs', '.lua', '.pl',
]);

const TEXT_NAMES = new Set(['Dockerfile', '.env', '.envrc', 'Makefile']);
const CONFIG_SUFFIXES = new Set(['.env', '.yml', '.yaml', '.toml', '.cfg', '.ini']);

// Mirrors arena/tlv-buildathon-2026/harness/check.py SECRETS patterns.
const SECRETS = [
  ['bearer-token', /\bbearer\s+(?=[A-Za-z0-9._\-]*\d)[A-Za-z0-9._\-]{20,}/i, false],
  ['api-key', /\bsk-[A-Za-z0-9._\-]{16,}/, false],
  ['groq-api-key', /\bgsk_[A-Za-z0-9._\-]{16,}/, false],
  ['nvidia-api-key', /\bnvapi-[A-Za-z0-9._\-]{16,}/, false],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/, false],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, false],
  ['env-assignment', /\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*=\s*\S+/i, true],
  ['url-credentials', /(?<=:\/\/)[^/\s:@"'\\]+:(?!\[redacted\]@)[^/\s@"'\\]+(?=@)/, false],
];

function git(repoDir, args, { allowFail = false, env = undefined } = {}) {
  try {
    return execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(env ? { env: { ...process.env, ...env } } : {}),
    }).trimEnd();
  } catch (err) {
    if (allowFail) {
      return null;
    }
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    const error = new Error(`git ${args.join(' ')} failed in ${repoDir}: ${stderr}`);
    error.stderr = stderr;
    throw error;
  }
}

function installPreCommitGuard(resultDir) {
  const hooksDir = path.join(resultDir, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, 'pre-commit');
  const script = [
    '#!/bin/sh',
    'if [ "${DF_MCP_INTERNAL_COMMIT:-}" != "1" ]; then',
    '  echo "ERROR: Direct git commit is blocked. Call MCP tool dfmcp_commit instead." >&2',
    '  exit 1',
    'fi',
    '',
  ].join('\n');
  fs.writeFileSync(hookPath, script, { mode: 0o755 });
  fs.chmodSync(hookPath, 0o755);
}

function validateStageNumber(stage) {
  if (!Number.isInteger(stage) || stage < 1 || stage > 8) {
    throw new Error(`Invalid stage ${String(stage)}: expected integer 1..8`);
  }
}

function chmodRecursiveReadOnlyPreserveExec(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    // Recurse children before locking the directory itself.
    for (const entry of fs.readdirSync(targetPath)) {
      chmodRecursiveReadOnlyPreserveExec(path.join(targetPath, entry));
    }
    fs.chmodSync(targetPath, 0o555);
  } else if (stat.isFile()) {
    fs.chmodSync(targetPath, stat.mode & 0o555);
  }
}

function chmodRecursiveWritablePreserveExec(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.chmodSync(targetPath, 0o755);
    for (const entry of fs.readdirSync(targetPath)) {
      chmodRecursiveWritablePreserveExec(path.join(targetPath, entry));
    }
  } else if (stat.isFile()) {
    const isExec = (stat.mode & 0o111) !== 0;
    fs.chmodSync(targetPath, isExec ? 0o755 : 0o644);
  }
}

function copyDirectoryWithLstatCheck(srcDir, destDir) {
  const srcStat = fs.lstatSync(srcDir);
  if (srcStat.isSymbolicLink()) {
    throw new Error(`Symlink not permitted in source directory: ${srcDir}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir)) {
    if (entry === '.git') continue;
    const srcPath = path.join(srcDir, entry);
    const destPath = path.join(destDir, entry);
    const stat = fs.lstatSync(srcPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink not permitted in submission stage folder: ${srcPath}`);
    }
    if (entry === '__pycache__' || entry === '.pytest_cache') continue;
    if (stat.isFile() && /\.(?:pyc|pyo)$/i.test(entry)) continue;
    if (stat.isDirectory()) {
      copyDirectoryWithLstatCheck(srcPath, destPath);
    } else if (stat.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      fs.chmodSync(destPath, (stat.mode & 0o111) !== 0 ? 0o755 : 0o644);
    }
  }
}

/**
 * Strip nested `.git` entries and reject any symlink inside a stage directory.
 */
export function sanitizeStageFolder(stageDir) {
  if (!fs.existsSync(stageDir)) {
    throw new Error(`Stage directory does not exist: ${stageDir}`);
  }
  const stack = [stageDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const curStat = fs.lstatSync(current);
    if (curStat.isSymbolicLink()) {
      throw new Error(`Symlink not permitted in submission stage folder: ${path.relative(stageDir, current)}`);
    }
    if (!curStat.isDirectory()) continue;

    for (const entry of fs.readdirSync(current)) {
      const fullPath = path.join(current, entry);
      const stat = fs.lstatSync(fullPath);
      if (entry === '.git') {
        if (stat.isDirectory()) {
          chmodRecursiveWritablePreserveExec(fullPath);
        }
        fs.rmSync(fullPath, { recursive: true, force: true });
        continue;
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`Symlink not permitted in submission stage folder: ${path.relative(stageDir, fullPath)}`);
      }
      if (entry === '__pycache__' || entry === '.pytest_cache') {
        if (stat.isDirectory()) {
          chmodRecursiveWritablePreserveExec(fullPath);
        }
        fs.rmSync(fullPath, { recursive: true, force: true });
        continue;
      }
      if (stat.isFile() && /\.(?:pyc|pyo)$/i.test(entry)) {
        fs.rmSync(fullPath, { force: true });
        continue;
      }
      if (stat.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

/**
 * Create isolated `result/` submission git repo and `scratch/` internal factory workspace.
 */
export function initRunDirectories({ runRoot }) {
  const absRoot = path.resolve(runRoot);
  const resultDir = path.join(absRoot, 'result');
  const scratchDir = path.join(absRoot, 'scratch');
  const checksDir = path.join(scratchDir, 'checks');
  const logsDir = path.join(scratchDir, 'logs');
  const worktreesDir = path.join(scratchDir, 'worktrees');
  const auditorRootDir = path.join(scratchDir, 'auditor');

  for (const dir of [resultDir, scratchDir, checksDir, logsDir, worktreesDir, auditorRootDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  if (!fs.existsSync(path.join(resultDir, '.git'))) {
    git(resultDir, ['init', '-b', 'main']);
    git(resultDir, ['config', 'user.name', 'dark-factory']);
    git(resultDir, ['config', 'user.email', 'factory@dark-factory.local']);
    git(resultDir, ['config', 'commit.gpgsign', 'false']);
  }

  return {
    runRoot: absRoot,
    resultDir,
    scratchDir,
    checksDir,
    logsDir,
    worktreesDir,
    auditorRootDir,
  };
}

function ensureInitialCommitOnMain(resultDir) {
  const head = git(resultDir, ['rev-parse', '--verify', 'HEAD'], { allowFail: true });
  if (head) {
    const branch = git(resultDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (branch !== 'main') {
      git(resultDir, ['checkout', 'main']);
    }
    return head;
  }

  const untrackedOrStaged = fs.readdirSync(resultDir).filter((name) => name !== '.git');
  if (untrackedOrStaged.length > 0) {
    git(resultDir, ['add', '--all']);
    git(resultDir, ['commit', '-m', 'Initialize submission repository'], {
      env: { DF_MCP_INTERNAL_COMMIT: '1' },
    });
  } else {
    git(resultDir, ['commit', '--allow-empty', '-m', 'Initialize submission repository'], {
      env: { DF_MCP_INTERNAL_COMMIT: '1' },
    });
  }
  return git(resultDir, ['rev-parse', 'HEAD']);
}

/**
 * Prepare an isolated Builder git worktree and a physically blind Spec-Auditor directory for Stage N.
 */
export function prepareStageWorkspace({
  resultDir,
  scratchDir,
  stage,
  scaffoldDir,
  resumeIfExists = true,
  forceReset = false,
}) {
  validateStageNumber(stage);
  const absResult = path.resolve(resultDir);
  const absScratch = path.resolve(scratchDir);
  const baseCommitSha = ensureInitialCommitOnMain(absResult);
  installPreCommitGuard(absResult);

  if (stage >= 2) {
    const prevStageDir = path.join(absResult, `stage-${stage - 1}`);
    if (!fs.existsSync(prevStageDir)) {
      throw new Error(`PRECONDITION_FAILED: previous stage folder stage-${stage - 1} does not exist on main`);
    }
    const prevTag = `stage-${stage - 1}-green`;
    const prevTagRef = git(absResult, ['rev-parse', '--verify', `refs/tags/${prevTag}`], { allowFail: true });
    if (!prevTagRef) {
      throw new Error(`PRECONDITION_FAILED: Stage ${stage - 1} is not genuinely sealed on main (missing git tag ${prevTag})`);
    }
  }

  const worktreesDir = path.join(absScratch, 'worktrees');
  fs.mkdirSync(worktreesDir, { recursive: true });
  const builderWorktreeDir = path.join(worktreesDir, `stage-${stage}-builder`);
  const branchName = `builder/stage-${stage}`;
  const stageDir = path.join(builderWorktreeDir, `stage-${stage}`);
  const auditorDir = path.join(absScratch, 'auditor', `stage-${stage}`);
  const auditorChecksDir = path.join(auditorDir, 'checks');
  const metaPath = path.join(absScratch, `stage-${stage}-workspace.json`);

  const branchExists = Boolean(git(absResult, ['rev-parse', '--verify', `refs/heads/${branchName}`], { allowFail: true }));
  const worktreeExists = fs.existsSync(builderWorktreeDir) && fs.existsSync(path.join(builderWorktreeDir, '.git'));
  const currentTag = `stage-${stage}-green`;
  const currentTagSha = git(absResult, ['rev-parse', '--verify', `refs/tags/${currentTag}`], { allowFail: true });
  if (currentTagSha && !forceReset) {
    throw new Error(`STAGE_SEALED: Stage ${stage} is already sealed (${currentTag}); refusing to recreate worktree or reset ${branchName}.`);
  }

  let resumed = false;
  let effectiveBaseCommit = baseCommitSha;

  if (resumeIfExists && !forceReset && worktreeExists && branchExists) {
    resumed = true;
    fs.mkdirSync(auditorChecksDir, { recursive: true });
    if (fs.existsSync(metaPath)) {
      try {
        const oldMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (oldMeta?.baseCommitSha) {
          effectiveBaseCommit = oldMeta.baseCommitSha;
        }
      } catch {
        // Ignore corrupt metadata and refresh cleanly.
      }
    }
    if (!fs.existsSync(stageDir)) {
      if (stage === 1) {
        if (scaffoldDir) {
          copyDirectoryWithLstatCheck(path.resolve(scaffoldDir), stageDir);
        } else {
          fs.mkdirSync(stageDir, { recursive: true });
        }
      } else {
        const prevInWorktree = path.join(builderWorktreeDir, `stage-${stage - 1}`);
        if (fs.existsSync(prevInWorktree)) {
          copyDirectoryWithLstatCheck(prevInWorktree, stageDir);
        } else {
          fs.mkdirSync(stageDir, { recursive: true });
        }
      }
    }
  } else {
    if (fs.existsSync(builderWorktreeDir)) {
      chmodRecursiveWritablePreserveExec(builderWorktreeDir);
      git(absResult, ['worktree', 'remove', '--force', builderWorktreeDir], { allowFail: true });
      if (fs.existsSync(builderWorktreeDir)) {
        fs.rmSync(builderWorktreeDir, { recursive: true, force: true });
      }
    }
    git(absResult, ['worktree', 'prune'], { allowFail: true });
    if (branchExists) {
      git(absResult, ['branch', '-D', branchName], { allowFail: true });
    }

    git(absResult, ['worktree', 'add', '-b', branchName, builderWorktreeDir, 'main']);

    if (stage === 1) {
      if (!fs.existsSync(stageDir) && scaffoldDir) {
        copyDirectoryWithLstatCheck(path.resolve(scaffoldDir), stageDir);
      } else if (!fs.existsSync(stageDir)) {
        fs.mkdirSync(stageDir, { recursive: true });
      }
    } else {
      const prevInWorktree = path.join(builderWorktreeDir, `stage-${stage - 1}`);
      if (!fs.existsSync(stageDir)) {
        copyDirectoryWithLstatCheck(prevInWorktree, stageDir);
      }
    }
  }

  sanitizeStageFolder(stageDir);

  // Lock older stage folders read-only while preserving file execute bits so git sees 0 mode diffs.
  for (let prev = 1; prev < stage; prev += 1) {
    const olderDir = path.join(builderWorktreeDir, `stage-${prev}`);
    if (fs.existsSync(olderDir)) {
      chmodRecursiveReadOnlyPreserveExec(olderDir);
    }
  }

  // Physically blind Spec-Auditor workspace containing only checks/ (zero Builder code).
  fs.mkdirSync(auditorChecksDir, { recursive: true });

  fs.writeFileSync(
    metaPath,
    JSON.stringify({
      stage,
      baseCommitSha: effectiveBaseCommit,
      builderWorktreeDir,
      auditorDir,
      branch: branchName,
    }, null, 2) + '\n',
    'utf8',
  );

  return {
    stage,
    baseCommitSha: effectiveBaseCommit,
    builderWorktreeDir,
    stageDir,
    auditorDir,
    resumed,
  };
}

function walkFilesAndLinks(dir, callback, relPrefix = '') {
  for (const entry of fs.readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    const relPath = relPrefix ? `${relPrefix}/${entry}` : entry;
    const stat = fs.lstatSync(fullPath);
    callback(fullPath, relPath, stat, entry);
    if (stat.isDirectory() && !stat.isSymbolicLink() && entry !== '.git') {
      walkFilesAndLinks(fullPath, callback, relPath);
    }
  }
}

function parseNullDelimitedGitPaths(raw) {
  if (!raw) return [];
  return raw.split('\0').filter(Boolean);
}

function parsePorcelainStatusZ(raw) {
  if (!raw) return [];
  const tokens = raw.split('\0').filter((t) => t.length > 0);
  const paths = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const firstPath = token.slice(3);
    paths.push(firstPath);
    if (xy.includes('R') || xy.includes('C')) {
      i += 1;
      if (i < tokens.length) paths.push(tokens[i]);
    }
  }
  return paths;
}

function readSourceTextForWarning(fullPath, stat, ext) {
  if (SOURCE_SUFFIXES.has(ext)) {
    return fs.readFileSync(fullPath, 'utf8');
  }
  if (stat.size < 2) return null;
  const fd = fs.openSync(fullPath, 'r');
  try {
    const head = Buffer.alloc(2);
    const bytesRead = fs.readSync(fd, head, 0, 2, 0);
    if (bytesRead < 2 || head[0] !== 0x23 || head[1] !== 0x21) return null;
  } finally {
    fs.closeSync(fd);
  }
  const buf = fs.readFileSync(fullPath);
  if (buf.includes(0)) return null;
  return buf.toString('utf8');
}

function collectStageHygieneWarnings({ stageDir, stagePrefix, stage }) {
  const warnings = [];
  if (stage > 1) {
    const runMdPath = path.join(stageDir, 'RUN.md');
    if (fs.existsSync(runMdPath) && !fs.lstatSync(runMdPath).isSymbolicLink() && fs.statSync(runMdPath).isFile()) {
      const runMdText = fs.readFileSync(runMdPath, 'utf8');
      const currentStageRegex = new RegExp(`\\bstage[\\s_-]*${stage}\\b`, 'i');
      if (/\bstage[\s_-]*1\b/i.test(runMdText) && !currentStageRegex.test(runMdText)) {
        warnings.push(`${stagePrefix}/RUN.md references Stage 1 instead of Stage ${stage}; update RUN.md for Stage ${stage}.`);
      }
    }
  }

  if (stage >= 2) {
    walkFilesAndLinks(stageDir, (fullPath, relPath, stat, baseName) => {
      if (!stat.isFile() || stat.isSymbolicLink()) return;
      const parts = relPath.split('/');
      if (parts.some((p) => SKIP_SCAN_DIRS.has(p))) return;
      const ext = path.extname(baseName).toLowerCase();
      if (ext === '.md') return;

      const content = readSourceTextForWarning(fullPath, stat, ext);
      if (content === null) return;

      const lineCount = content.split('\n').length;
      if (lineCount > 1500) {
        warnings.push(`${stagePrefix}/${relPath} has ${lineCount} lines (> 1500); consider splitting into cohesive modules for maintainability.`);
      }
    });
  }

  warnings.push(...collectCodeQualityWarnings({ stageDir, stagePrefix, stage, skipDirs: SKIP_SCAN_DIRS }));

  return warnings;
}

/**
 * Validate submission hygiene, path isolation, absence of nested .git/symlinks, and secret scan.
 */
export function validateSubmissionHygiene({ worktreeDir, stage, baseCommitSha }) {
  validateStageNumber(stage);
  const absWorktree = path.resolve(worktreeDir);
  const problems = [];
  const warnings = [];
  const stagePrefix = `stage-${stage}`;
  const stageDir = path.join(absWorktree, stagePrefix);

  if (!fs.existsSync(stageDir) || !fs.statSync(stageDir).isDirectory()) {
    problems.push(`${stagePrefix}/ directory is missing`);
  } else {
    for (const required of ['Dockerfile', 'RUN.md']) {
      const target = path.join(stageDir, required);
      if (!fs.existsSync(target) || fs.lstatSync(target).isSymbolicLink() || !fs.statSync(target).isFile()) {
        problems.push(`${stagePrefix}/${required} is missing or not a regular file (expected at ${target})`);
      } else {
        const content = fs.readFileSync(target, 'utf8');
        if (!content.trim()) {
          problems.push(`${stagePrefix}/${required} is empty; write real contents at ${target} before committing`);
        } else if (required === 'Dockerfile') {
          if (!/^\s*FROM\s+\S+/mi.test(content)) {
            problems.push(`${stagePrefix}/Dockerfile must contain a valid FROM instruction`);
          }
          if (!/^\s*(CMD|ENTRYPOINT)\s+/mi.test(content)) {
            problems.push(`${stagePrefix}/Dockerfile must contain a CMD or ENTRYPOINT to start the service`);
          }
          if (/^\s*RUN\s+.*\b(pip3?\s+install|npm\s+(ci|install)|apt-get\s+(update|install)|apk\s+add)\b/mi.test(content)) {
            problems.push(`${stagePrefix}/Dockerfile attempts network package install (pip/npm/apt/apk), which fails under offline docker build --network=none; use standard-library runtime (e.g. FROM python:3.12-alpine with http.server) or vendored files`);
          }
        }
      }
    }

    // Ensure at least one non-empty application source file exists inside stage-<N>/,
    // verify generic /health + PORT contract, and syntax-check Python source files before committing.
    let hasSourceFile = false;
    let hasHealthRoute = false;
    let hasPortBinding = false;
    const dockerfilePath = path.join(stageDir, 'Dockerfile');
    if (fs.existsSync(dockerfilePath) && fs.statSync(dockerfilePath).isFile()) {
      const dockerText = fs.readFileSync(dockerfilePath, 'utf8');
      if (/\bPORT\b/.test(dockerText)) {
        hasPortBinding = true;
      }
    }
    walkFilesAndLinks(stageDir, (fullPath, relPath, stat, baseName) => {
      if (!stat.isFile() || stat.isSymbolicLink()) return;
      if (baseName === 'Dockerfile' || baseName === 'RUN.md' || baseName === 'README.md') return;
      const ext = path.extname(baseName).toLowerCase();
      let isSourceCandidate = SOURCE_SUFFIXES.has(ext) && stat.size > 0;
      let srcText = null;
      if (!isSourceCandidate && ext === '' && stat.size > 0 && stat.size <= 512 * 1024) {
        const buf = fs.readFileSync(fullPath);
        if (!buf.includes(0)) {
          const text = buf.toString('utf8');
          if (text.startsWith('#!') || (stat.mode & 0o111) !== 0) {
            isSourceCandidate = true;
            srcText = text;
          }
        }
      }
      if (isSourceCandidate) {
        hasSourceFile = true;
        if (srcText === null) {
          srcText = fs.readFileSync(fullPath, 'utf8');
        }
        if (/\/health\b|['"]health['"]/.test(srcText)) hasHealthRoute = true;
        if (/\bPORT\b/.test(srcText)) hasPortBinding = true;
      }
      if (ext === '.py' && stat.size > 0) {
        try {
          execFileSync('python3', ['-B', '-c', "import sys; compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec')", fullPath], { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
          const stderr = String(err.stderr || err.message || '').trim().slice(0, 300);
          const hint = stderr.includes('prior to global declaration')
            ? ' Hint: put ONE "global <name>" on the very first line of the function (never inside if/elif branches), or store mutable state on a class/dict.'
            : '';
          problems.push(`Python syntax error in ${stagePrefix}/${relPath}: ${stderr}.${hint} Fix it and call dfmcp_commit again.`);
        }
        const pyText = fs.readFileSync(fullPath, 'utf8');
        if (/\bos\.environ\b|\bos\.getenv\b/.test(pyText) && !/^\s*(?:import\s+[^#\n]*\bos\b|from\s+os\s+import\b)/m.test(pyText)) {
          problems.push(`${stagePrefix}/${relPath} uses os.environ/os.getenv without importing os; add "import os" at the top of the file.`);
        }
        if (/BaseHTTPRequestHandler/.test(pyText) && /self\.command\s*==\s*['"](POST|PUT|DELETE|PATCH)['"]/.test(pyText)) {
          const missingMethods = [];
          for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
            if (
              new RegExp(`self\\.command\\s*==\\s*['"]${method}['"]`).test(pyText)
              && !new RegExp(`def\\s+do_${method}\\s*\\(`).test(pyText)
            ) {
              missingMethods.push(`def do_${method}(self):`);
            }
          }
          if (missingMethods.length > 0) {
            problems.push(
              `${stagePrefix}/${relPath} checks self.command instead of defining separate BaseHTTPRequestHandler methods (${missingMethods.join(', ')}). Python BaseHTTPRequestHandler returns 501 Unsupported method unless each HTTP verb has its own do_<VERB> method; define ${missingMethods.join(', ')} and call dfmcp_commit again.`,
            );
          }
        }
      }
    });
    if (!hasSourceFile) {
      problems.push(`${stagePrefix}/ has no non-empty application source file (e.g. server.py or index.js) at ${stageDir}`);
    } else {
      if (!hasHealthRoute) {
        problems.push(`${stagePrefix}/ source files do not define the required /health endpoint returning HTTP 200 JSON {"status":"ok"}; add /health before calling dfmcp_commit.`);
      }
      if (!hasPortBinding) {
        problems.push(`${stagePrefix}/ source files do not read the listening PORT environment variable (default 8080); bind 0.0.0.0 on PORT before calling dfmcp_commit.`);
      }
    }
    warnings.push(...collectStageHygieneWarnings({ stageDir, stagePrefix, stage }));
  }

  // Check nested .git, symlinks inside stage-*, and forbidden internal factory artifacts.
  walkFilesAndLinks(absWorktree, (fullPath, relPath, stat, baseName) => {
    const parts = relPath.split('/');
    if (parts[0] === '.git') return;

    if (FORBIDDEN_INTERNAL_NAMES.has(baseName)) {
      problems.push(`Forbidden internal factory artifact present in submission tree: ${relPath}`);
    }
    if (/^stage-[1-8]-spec\.md$/i.test(baseName)) {
      const realSpec = path.resolve(absWorktree, '..', `stage-${stage}-spec.md`);
      problems.push(`Do NOT create ${relPath} inside ${stagePrefix}/; delete it and read the REAL specification at ${realSpec} via cat ${realSpec}`);
    }

    if (/^stage-[1-8]$/.test(parts[0]) && parts.length > 1) {
      if (baseName === '.git') {
        problems.push(`Nested .git entry is forbidden inside ${parts[0]}/: ${relPath}`);
      }
      if (parts[0] === stagePrefix && stat.isSymbolicLink()) {
        problems.push(`Symlink is forbidden inside ${stagePrefix}/: ${relPath}`);
      }
    }
  });

  // Verify no edits/untracked files outside stage-<N>/ compared to baseCommitSha.
  if (fs.existsSync(path.join(absWorktree, '.git'))) {
    const statusRaw = execFileSync('git', ['-C', absWorktree, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      encoding: 'utf8',
    });
    for (const relPath of parsePorcelainStatusZ(statusRaw)) {
      if (relPath !== stagePrefix && !relPath.startsWith(`${stagePrefix}/`)) {
        problems.push(`Uncommitted modification outside ${stagePrefix}/: ${relPath}`);
      }
    }

    if (baseCommitSha) {
      const diffRaw = execFileSync('git', ['-C', absWorktree, 'diff', '--name-only', '-z', baseCommitSha], {
        encoding: 'utf8',
      });
      for (const relPath of parseNullDelimitedGitPaths(diffRaw)) {
        if (relPath !== stagePrefix && !relPath.startsWith(`${stagePrefix}/`)) {
          problems.push(`Committed modification outside ${stagePrefix}/ since base commit: ${relPath}`);
        }
      }
    }
  }

  // Secret scan on text/config files inside stage-<N>/ mirroring harness/check.py.
  if (fs.existsSync(stageDir) && fs.statSync(stageDir).isDirectory()) {
    walkFilesAndLinks(stageDir, (fullPath, relPath, stat, baseName) => {
      if (!stat.isFile() || stat.isSymbolicLink()) return;
      const parts = relPath.split('/');
      if (parts.some((p) => SKIP_SCAN_DIRS.has(p))) return;
      const ext = path.extname(baseName).toLowerCase();
      if (!TEXT_SUFFIXES.has(ext) && !TEXT_NAMES.has(baseName)) return;
      const isConfig = CONFIG_SUFFIXES.has(ext) || TEXT_NAMES.has(baseName);

      let text;
      try {
        text = fs.readFileSync(fullPath, 'utf8');
      } catch {
        return;
      }
      for (const [kind, regex, configOnly] of SECRETS) {
        if (configOnly && !isConfig) continue;
        if (regex.test(text)) {
          problems.push(`${stagePrefix}/${relPath} matches secret pattern (${kind})`);
          break;
        }
      }
    });
  }

  return { ok: problems.length === 0, problems, warnings };
}

/**
 * Remove transient Python bytecode/cache artifacts (__pycache__, .pytest_cache, *.pyc, *.pyo)
 * while ignoring symlinks (so symlink rejection continues to work as designed).
 */
function stripTransientBytecodeArtifacts(stageDir) {
  if (!fs.existsSync(stageDir)) return;
  const stack = [stageDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const curStat = fs.lstatSync(current);
    if (curStat.isSymbolicLink() || !curStat.isDirectory()) continue;

    for (const entry of fs.readdirSync(current)) {
      const fullPath = path.join(current, entry);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) continue;
      if (entry === '__pycache__' || entry === '.pytest_cache') {
        if (stat.isDirectory()) {
          chmodRecursiveWritablePreserveExec(fullPath);
        }
        fs.rmSync(fullPath, { recursive: true, force: true });
        continue;
      }
      if (stat.isFile() && /\.(?:pyc|pyo)$/i.test(entry)) {
        fs.rmSync(fullPath, { force: true });
        continue;
      }
      if (stat.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

/**
 * Commit a clean Stage N candidate exclusively inside stage-<N>/ (no amend/rebase/squash).
 */
export function commitStageCandidate({
  resultDir,
  scratchDir,
  stage,
  message,
  authorName = 'dark-factory-builder',
  authorEmail = 'builder@dark-factory.local',
}) {
  validateStageNumber(stage);
  if (!message || !String(message).trim()) {
    throw new Error('Commit message must be non-empty');
  }

  const absScratch = path.resolve(scratchDir);
  const metaPath = path.join(absScratch, `stage-${stage}-workspace.json`);
  if (!fs.existsSync(metaPath)) {
    throw new Error(`Stage workspace metadata missing for stage-${stage}: ${metaPath}`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const { baseCommitSha, builderWorktreeDir, branch } = meta;
  const stagePrefix = `stage-${stage}`;

  const statusRaw = execFileSync(
    'git',
    ['-C', builderWorktreeDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    { encoding: 'utf8' },
  );
  const outOfStage = parsePorcelainStatusZ(statusRaw).filter(
    (p) => p !== stagePrefix && !p.startsWith(`${stagePrefix}/`),
  );
  if (outOfStage.length > 0) {
    throw new Error(`FORBIDDEN_PATH_MODIFICATION: paths outside ${stagePrefix}/ changed: ${outOfStage.join(', ')}`);
  }

  const hygiene = validateSubmissionHygiene({ worktreeDir: builderWorktreeDir, stage, baseCommitSha });
  if (!hygiene.ok) {
    throw new Error(`SUBMISSION_HYGIENE_FAILED: ${hygiene.problems.join(' | ')}`);
  }

  stripTransientBytecodeArtifacts(path.join(builderWorktreeDir, stagePrefix));

  git(builderWorktreeDir, ['add', '--all', '--', stagePrefix]);

  const stagedRaw = execFileSync(
    'git',
    ['-C', builderWorktreeDir, 'diff', '--cached', '--name-only', '-z'],
    { encoding: 'utf8' },
  );
  const changedFiles = parseNullDelimitedGitPaths(stagedRaw);
  const stageExistsInHead = git(builderWorktreeDir, ['cat-file', '-e', `HEAD:${stagePrefix}`], { allowFail: true }) !== null;
  if (changedFiles.length === 0 && stageExistsInHead) {
    throw new Error(`NO_CHANGES: no changes to commit in ${stagePrefix}/`);
  }

  git(builderWorktreeDir, [
    '-c', `user.name=${authorName}`,
    '-c', `user.email=${authorEmail}`,
    '-c', 'commit.gpgsign=false',
    'commit',
    '-m', message,
  ], { env: { DF_MCP_INTERNAL_COMMIT: '1' } });

  const commitSha = git(builderWorktreeDir, ['rev-parse', 'HEAD']);
  const treeLines = git(builderWorktreeDir, ['ls-tree', '-r', 'HEAD', '--', stagePrefix]);
  for (const line of treeLines.split('\n').filter(Boolean)) {
    if (line.startsWith('160000 ')) {
      throw new Error(`GITLINK_DETECTED: submodule gitlink committed in ${stagePrefix}: ${line}`);
    }
  }

  return { commitSha, branch, changedFiles, warnings: hygiene.warnings || [] };
}

/**
 * Restore the isolated stage worktree (branch builder/stage-N) back to a previously
 * verified baseline commit and discard any uncommitted scratch changes inside stage-N/.
 * Re-locks earlier stage folders read-only so stage boundaries remain intact.
 */
export function restoreStageWorktreeToCommit({ scratchDir, stage, commitSha }) {
  validateStageNumber(stage);
  if (!commitSha || !String(commitSha).trim()) {
    throw new Error('restoreStageWorktreeToCommit requires commitSha');
  }
  const absScratch = path.resolve(scratchDir);
  const metaPath = path.join(absScratch, `stage-${stage}-workspace.json`);
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
  const builderWorktreeDir = meta.builderWorktreeDir || path.join(absScratch, 'worktrees', `stage-${stage}-builder`);
  if (!fs.existsSync(builderWorktreeDir) || !fs.existsSync(path.join(builderWorktreeDir, '.git'))) {
    return { restored: false, worktreeMissing: true, commitSha };
  }

  const stagePrefix = `stage-${stage}`;
  for (let prev = 1; prev < stage; prev += 1) {
    const olderDir = path.join(builderWorktreeDir, `stage-${prev}`);
    if (fs.existsSync(olderDir)) {
      chmodRecursiveWritablePreserveExec(olderDir);
    }
  }
  const stageDir = path.join(builderWorktreeDir, stagePrefix);
  if (fs.existsSync(stageDir)) {
    chmodRecursiveWritablePreserveExec(stageDir);
  }

  git(builderWorktreeDir, ['reset', '--hard', commitSha]);
  git(builderWorktreeDir, ['clean', '-fd', '--', stagePrefix]);
  stripTransientBytecodeArtifacts(stageDir);

  for (let prev = 1; prev < stage; prev += 1) {
    const olderDir = path.join(builderWorktreeDir, `stage-${prev}`);
    if (fs.existsSync(olderDir)) {
      chmodRecursiveReadOnlyPreserveExec(olderDir);
    }
  }

  const headSha = git(builderWorktreeDir, ['rev-parse', 'HEAD']);
  return { restored: true, commitSha: headSha };
}

/**
 * Seal a verified candidate commit onto main via merge --no-ff and immutable tag stage-N-green.
 * Crash-recoverable: recovers if merge or tag already completed for exact candidate, and NEVER force-overwrites an existing tag.
 */
export function sealStageToMain({ resultDir, scratchDir, stage, commitSha, expectedBaseCommitSha }) {
  validateStageNumber(stage);
  const absResult = path.resolve(resultDir);
  const absScratch = path.resolve(scratchDir);
  const metaPath = path.join(absScratch, `stage-${stage}-workspace.json`);
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
  const builderWorktreeDir = meta.builderWorktreeDir || path.join(absScratch, 'worktrees', `stage-${stage}-builder`);
  const baseCommitSha = expectedBaseCommitSha || meta.baseCommitSha || ensureInitialCommitOnMain(absResult);

  const verifiedSha = git(absResult, ['rev-parse', '--verify', `${commitSha}^{commit}`]);
  const candidateTree = git(absResult, ['rev-parse', `${verifiedSha}^{tree}`]);
  const branchName = `builder/stage-${stage}`;
  const tag = `stage-${stage}-green`;

  const isExactVerifiedMerge = (sha) => {
    if (!sha) return false;
    const shaTree = git(absResult, ['rev-parse', `${sha}^{tree}`], { allowFail: true });
    if (shaTree !== candidateTree) return false;
    const p1 = git(absResult, ['rev-parse', '--verify', `${sha}^1`], { allowFail: true });
    const p2 = git(absResult, ['rev-parse', '--verify', `${sha}^2`], { allowFail: true });
    if (p1 === baseCommitSha && p2 === verifiedSha) return true;
    return sha === verifiedSha;
  };

  // 1. Check if immutable green tag already exists (must match exact verified merge + tree).
  const existingTagSha = git(absResult, ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { allowFail: true });
  if (existingTagSha) {
    if (isExactVerifiedMerge(existingTagSha)) {
      const wtDirty = fs.existsSync(builderWorktreeDir)
        && Boolean(git(builderWorktreeDir, ['status', '--porcelain', '--untracked-files=all'], { allowFail: true }));
      if (!wtDirty && fs.existsSync(builderWorktreeDir)) {
        chmodRecursiveWritablePreserveExec(builderWorktreeDir);
        git(absResult, ['worktree', 'remove', '--force', builderWorktreeDir], { allowFail: true });
        if (fs.existsSync(builderWorktreeDir)) {
          fs.rmSync(builderWorktreeDir, { recursive: true, force: true });
        }
        git(absResult, ['worktree', 'prune'], { allowFail: true });
      }
      return { mainCommitSha: existingTagSha, candidateCommitSha: verifiedSha, tag, recovered: true };
    }
    throw new Error(`TAG_EXISTS: Refusing to overwrite immutable existing tag ${tag} (points to ${existingTagSha}, expected merge of base=${baseCommitSha} and candidate=${verifiedSha} with tree=${candidateTree})`);
  }

  // 2. Verify builder branch tip & dirty worktree BEFORE touching worktree or main.
  const branchHead = git(absResult, ['rev-parse', '--verify', `refs/heads/${branchName}`], { allowFail: true });
  if (branchHead && branchHead !== verifiedSha) {
    throw new Error(`STALE_COMMIT: Builder branch ${branchName} is at ${branchHead}, not verified commit ${verifiedSha}. Re-verify the latest commit instead of sealing.`);
  }
  if (fs.existsSync(builderWorktreeDir) && fs.existsSync(path.join(builderWorktreeDir, '.git'))) {
    const wtStatus = git(builderWorktreeDir, ['status', '--porcelain', '--untracked-files=all']);
    if (wtStatus && wtStatus.trim().length > 0) {
      throw new Error(`DIRTY_WORKTREE: Builder worktree has unsaved modifications or untracked files (${wtStatus.split('\n')[0]}). Commit with dfmcp_commit and re-verify before sealing.`);
    }
  }

  const currentBranch = git(absResult, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (currentBranch !== 'main') {
    git(absResult, ['checkout', 'main']);
  }

  // 3. Check main HEAD before validating/merging.
  const headSha = git(absResult, ['rev-parse', 'HEAD']);
  let mainCommitSha;
  let recovered = false;

  if (isExactVerifiedMerge(headSha)) {
    mainCommitSha = headSha;
    recovered = true;
  } else {
    if (headSha !== baseCommitSha) {
      throw new Error(`BASE_COMMIT_DRIFT: main moved from expected base ${baseCommitSha} to ${headSha}. Re-run verification or resolve main drift before sealing.`);
    }

    // Validate the exact candidate snapshot in a temporary detached worktree before merging.
    const verifyWorktree = fs.mkdtempSync(path.join(os.tmpdir(), `df-seal-verify-s${stage}-`));
    try {
      git(absResult, ['worktree', 'add', '--detach', verifyWorktree, verifiedSha]);
      const hygiene = validateSubmissionHygiene({ worktreeDir: verifyWorktree, stage, baseCommitSha });
      if (!hygiene.ok) {
        throw new Error(`SEAL_HYGIENE_FAILED: ${hygiene.problems.join(' | ')}`);
      }
    } finally {
      chmodRecursiveWritablePreserveExec(verifyWorktree);
      git(absResult, ['worktree', 'remove', '--force', verifyWorktree], { allowFail: true });
      fs.rmSync(verifyWorktree, { recursive: true, force: true });
    }

    git(absResult, [
      '-c', 'user.name=dark-factory-verifier',
      '-c', 'user.email=verifier@dark-factory.local',
      '-c', 'commit.gpgsign=false',
      'merge',
      '--no-ff',
      '-m', `Seal stage-${stage} (${verifiedSha.slice(0, 12)})`,
      verifiedSha,
    ], { env: { DF_MCP_INTERNAL_COMMIT: '1' } });
    mainCommitSha = git(absResult, ['rev-parse', 'HEAD']);
    if (!isExactVerifiedMerge(mainCommitSha)) {
      git(absResult, ['reset', '--hard', headSha], { env: { DF_MCP_INTERNAL_COMMIT: '1' } });
      throw new Error(`SEAL_TREE_MISMATCH: Merged tree on main (${mainCommitSha}) does not match verified candidate tree (${candidateTree}); reverted main to ${headSha}.`);
    }
  }

  // Never use `git tag -f`: create immutable tag non-destructively.
  git(absResult, ['tag', tag, mainCommitSha]);

  // Only remove the clean Builder worktree AFTER merge, tree verification, and tag succeed.
  if (fs.existsSync(builderWorktreeDir)) {
    chmodRecursiveWritablePreserveExec(builderWorktreeDir);
    git(absResult, ['worktree', 'remove', '--force', builderWorktreeDir], { allowFail: true });
    if (fs.existsSync(builderWorktreeDir)) {
      fs.rmSync(builderWorktreeDir, { recursive: true, force: true });
    }
  }
  git(absResult, ['worktree', 'prune'], { allowFail: true });

  return { mainCommitSha, candidateCommitSha: verifiedSha, tag, ...(recovered ? { recovered: true } : {}) };
}
