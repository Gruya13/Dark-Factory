import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  commitStageCandidate,
  initRunDirectories,
  prepareStageWorkspace,
  sealStageToMain,
} from './stage-workspace.mjs';
import {
  runIsolatedServiceGate,
  runOfficialHarnessGate,
} from './docker-offline-gate.mjs';
import { distillFailureLogs } from './log-distiller.mjs';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'dark-factory-mcp', version: '0.1.0' };

export const TOOLS = [
  {
    name: 'dfmcp_prepare',
    description: 'Initialize run directories and prepare isolated Builder worktree and blind Spec-Auditor workspace for Stage N.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Stage number (1..4).',
        },
        spec_text: {
          type: 'string',
          minLength: 1,
          description: 'Optional verbatim Stage N specification from user chat (overrides any --spec-dir file on disk).',
        },
      },
      required: ['stage'],
      additionalProperties: false,
    },
  },
  {
    name: 'dfmcp_write_file',
    description: 'Atomically write a complete UTF-8 file inside your role-scoped stage directory (Builder: stage-<N>/; Spec-Auditor: auditor/stage-<N>/checks/). Always prefer this over shell heredocs.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Stage number (1..4).',
        },
        path: {
          type: 'string',
          minLength: 1,
          description: 'Relative file path inside your stage directory (e.g. "Dockerfile", "server.py", "RUN.md", or "test_stage_1.py").',
        },
        content: {
          type: 'string',
          minLength: 1,
          description: 'Full non-empty UTF-8 file content to write.',
        },
      },
      required: ['stage', 'path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'dfmcp_commit',
    description: 'Validate hygiene and commit Builder changes exclusively inside stage-<N>/ on the stage branch.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Stage number (1..4).',
        },
        summary: {
          type: 'string',
          minLength: 1,
          description: 'Concise commit summary message.',
        },
      },
      required: ['stage', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'dfmcp_register_tests',
    description: 'Validate and register Stage N spec pytest files into scratch/checks/stage-<N>/ and record deterministic SHA-256.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Stage number (1..4).',
        },
        clauses_count: {
          type: 'integer',
          minimum: 1,
          description: 'Number of specification clauses covered (>= 1).',
        },
      },
      required: ['stage', 'clauses_count'],
      additionalProperties: false,
    },
  },
  {
    name: 'dfmcp_verify',
    description: 'Verify a frozen commit_sha in an isolated offline Docker gate with cumulative stage-1..N suites and record the verdict.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Stage number (1..4).',
        },
        commit_sha: {
          type: 'string',
          minLength: 4,
          description: 'Git commit SHA to verify.',
        },
      },
      required: ['stage', 'commit_sha'],
      additionalProperties: false,
    },
  },
  {
    name: 'dfmcp_seal',
    description: 'Seal a verified (commit_sha, spec_tests_sha256) pair onto main, tag stage-N-green, and append to scratch/MEMORY.md.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Stage number (1..4).',
        },
        commit_sha: {
          type: 'string',
          minLength: 4,
          description: 'Verified candidate commit SHA.',
        },
        spec_tests_sha256: {
          type: 'string',
          minLength: 1,
          description: 'Registered SHA-256 digest of the Stage N spec test suite.',
        },
      },
      required: ['stage', 'commit_sha', 'spec_tests_sha256'],
      additionalProperties: false,
    },
  },
];

export const ROLE_ALLOWED_TOOLS = {
  coordinator: ['dfmcp_prepare'],
  builder: ['dfmcp_write_file', 'dfmcp_commit'],
  'spec-auditor': ['dfmcp_write_file', 'dfmcp_register_tests'],
  verifier: ['dfmcp_verify', 'dfmcp_seal'],
};

export function getToolsForRole(seatRole) {
  const role = String(seatRole || '').trim().toLowerCase();
  if (!role || role === 'all') {
    return TOOLS;
  }
  const allowed = ROLE_ALLOWED_TOOLS[role];
  if (!allowed) {
    return TOOLS;
  }
  const allowedSet = new Set(allowed);
  return TOOLS.filter((t) => allowedSet.has(t.name));
}

export function parseConfig(argv = process.argv.slice(2), env = process.env) {
  const cfg = {
    runRoot: env.DF_RUN_ROOT || '',
    scaffoldDir: env.DF_SCAFFOLD_DIR || '',
    specDir: env.DF_SPEC_DIR || '',
    track: env.DF_TRACK || '',
    harnessRoot: env.DF_HARNESS_ROOT || '',
    harnessPython: env.DF_HARNESS_PYTHON || 'python3',
    seatRole: (env.DF_SEAT_ROLE || '').trim().toLowerCase(),
  };

  const flagMap = {
    '--run-root': 'runRoot',
    '--scaffold-dir': 'scaffoldDir',
    '--spec-dir': 'specDir',
    '--track': 'track',
    '--harness-root': 'harnessRoot',
    '--harness-python': 'harnessPython',
    '--role': 'seatRole',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (flag in flagMap) {
        cfg[flagMap[flag]] = val;
      }
    } else if (arg in flagMap && i + 1 < argv.length) {
      cfg[flagMap[arg]] = argv[i + 1];
      i += 1;
    }
  }

  return cfg;
}

function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`,
  );
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function git(repoDir, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch (err) {
    if (allowFail) return null;
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`git ${args.join(' ')} failed in ${repoDir}: ${stderr}`);
  }
}

function chmodRecursiveWritable(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.chmodSync(targetPath, 0o755);
    for (const entry of fs.readdirSync(targetPath)) {
      chmodRecursiveWritable(path.join(targetPath, entry));
    }
  } else if (stat.isFile()) {
    const isExec = (stat.mode & 0o111) !== 0;
    fs.chmodSync(targetPath, isExec ? 0o755 : 0o644);
  }
}

function assertAllowedKeys(args, allowedKeys, toolName) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`${toolName}: arguments must be an object`);
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new Error(`${toolName}: unexpected argument "${key}"`);
    }
  }
}

function assertStage(stage, toolName) {
  if (!Number.isInteger(stage) || stage < 1 || stage > 4) {
    throw new Error(`${toolName}: stage must be an integer between 1 and 4`);
  }
}

function assertNonEmptyString(value, fieldName, toolName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${toolName}: ${fieldName} must be a non-empty string`);
  }
}

function stageStatePath(scratchDir, stage) {
  return path.join(scratchDir, `stage-${stage}-state.json`);
}

function readStageState(scratchDir, stage) {
  const p = stageStatePath(scratchDir, stage);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeStageState(scratchDir, stage, state) {
  atomicWriteFileSync(stageStatePath(scratchDir, stage), JSON.stringify(state, null, 2) + '\n');
}

function withStageStateLock(scratchDir, stage, fn) {
  const lockPath = path.join(scratchDir, `stage-${stage}-state.lock`);
  fs.mkdirSync(scratchDir, { recursive: true });
  const deadline = Date.now() + 5000;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 30_000) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for stage-${stage}-state.lock`);
      }
      Atomics.wait(sleepBuf, 0, 0, 15);
    }
  }

  try {
    return fn();
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

function codePointSort(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function listPythonFilesRelative(rootDir) {
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) return [];
  const results = [];
  const walk = (dir, relPrefix) => {
    for (const entry of fs.readdirSync(dir)) {
      if (entry === '__pycache__' || entry === '.pytest_cache' || entry === '.git') continue;
      const fullPath = path.join(dir, entry);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry}` : entry;
      if (stat.isDirectory()) {
        walk(fullPath, relPath);
      } else if (stat.isFile() && entry.endsWith('.py')) {
        results.push(relPath);
      }
    }
  };
  walk(rootDir, '');
  results.sort(codePointSort);
  return results;
}

function filterTestPyFiles(relFiles) {
  return relFiles.filter((rel) => /^test_.*\.py$/.test(path.posix.basename(rel)));
}

function hasDefTest(rootDir, testRelFiles) {
  for (const rel of testRelFiles) {
    const content = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    if (content.includes('def test_')) return true;
  }
  return false;
}

function computeFilesSha256(rootDir, sortedRelFiles) {
  const hash = crypto.createHash('sha256');
  for (const rel of sortedRelFiles) {
    hash.update(`${rel}\0`, 'utf8');
    hash.update(fs.readFileSync(path.join(rootDir, rel)));
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

function syncPyFiles(srcDir, destDir, relFiles) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  for (const rel of relFiles) {
    const srcPath = path.join(srcDir, rel);
    const destPath = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
  }
}

function verdictKey(commitSha, specTestsSha256) {
  return `${commitSha}::${specTestsSha256}`;
}

function toolJsonResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(payload.ok === false ? { isError: true } : {}),
  };
}

function requireRunRoot(config, toolName) {
  if (!config.runRoot || !String(config.runRoot).trim()) {
    throw new Error(`${toolName}: DF_RUN_ROOT / --run-root is required`);
  }
  return path.resolve(config.runRoot);
}

async function handlePrepare(args, config) {
  assertAllowedKeys(args, ['stage', 'spec_text'], 'dfmcp_prepare');
  assertStage(args.stage, 'dfmcp_prepare');
  if (args.spec_text !== undefined) {
    assertNonEmptyString(args.spec_text, 'spec_text', 'dfmcp_prepare');
  }

  const runRoot = requireRunRoot(config, 'dfmcp_prepare');
  const hasInlineSpec = typeof args.spec_text === 'string' && args.spec_text.trim().length > 0;
  const cfgSpecPath = config.specDir
    ? path.join(path.resolve(config.specDir), `stage-${args.stage}.md`)
    : null;
  const hasDiskSpec = Boolean(cfgSpecPath && fs.existsSync(cfgSpecPath) && fs.statSync(cfgSpecPath).isFile());

  if (!hasInlineSpec && !hasDiskSpec) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      error: `ACTION_REQUIRED: No specification file exists on disk for Stage ${args.stage}. Call dfmcp_prepare({ stage: ${args.stage}, spec_text: "<verbatim Stage ${args.stage} specification>" }) so stage-${args.stage}-spec.md is written on disk for Builder and Spec-Auditor.`,
    });
  }

  const dirs = initRunDirectories({ runRoot });
  const prepared = prepareStageWorkspace({
    resultDir: dirs.resultDir,
    scratchDir: dirs.scratchDir,
    stage: args.stage,
    scaffoldDir: config.scaffoldDir || undefined,
  });

  // Clear any stale stage state or previously registered tests so re-preparing a stage
  // never verifies a new candidate against leftover tests from an earlier session.
  fs.rmSync(stageStatePath(dirs.scratchDir, args.stage), { force: true });
  fs.rmSync(path.join(dirs.scratchDir, `stage-${args.stage}-state.lock`), { force: true });
  fs.rmSync(path.join(dirs.checksDir, `stage-${args.stage}`), { recursive: true, force: true });
  const auditorChecksDir = path.join(prepared.auditorDir, 'checks');
  fs.rmSync(auditorChecksDir, { recursive: true, force: true });
  fs.mkdirSync(auditorChecksDir, { recursive: true });

  let builderSpecPath = null;
  let specText = null;
  let specSource = null;
  const specDestDir = path.join(prepared.auditorDir, 'spec');
  const auditorSpecPath = path.join(specDestDir, `stage-${args.stage}.md`);
  const worktreeSpecPath = path.join(dirs.worktreesDir, `stage-${args.stage}-spec.md`);

  if (hasInlineSpec) {
    specText = args.spec_text.trim();
    atomicWriteFileSync(auditorSpecPath, `${specText}\n`);
    atomicWriteFileSync(worktreeSpecPath, `${specText}\n`);
    builderSpecPath = worktreeSpecPath;
    specSource = 'inline';
  } else if (hasDiskSpec) {
    fs.mkdirSync(specDestDir, { recursive: true });
    fs.copyFileSync(cfgSpecPath, auditorSpecPath);
    fs.copyFileSync(cfgSpecPath, worktreeSpecPath);
    builderSpecPath = worktreeSpecPath;
    specText = fs.readFileSync(cfgSpecPath, 'utf8').trim();
    specSource = 'spec-dir';
  }

  return toolJsonResult({
    ok: true,
    stage: prepared.stage,
    builderWorktreeDir: prepared.builderWorktreeDir,
    stageDir: prepared.stageDir,
    auditorDir: prepared.auditorDir,
    ...(builderSpecPath ? { builderSpecPath } : {}),
    ...(specText ? { specText } : {}),
    ...(specSource ? { specSource } : {}),
    baseCommitSha: prepared.baseCommitSha,
  });
}

async function handleWriteFile(args, config) {
  assertAllowedKeys(args, ['stage', 'path', 'content'], 'dfmcp_write_file');
  assertStage(args.stage, 'dfmcp_write_file');
  assertNonEmptyString(args.path, 'path', 'dfmcp_write_file');
  assertNonEmptyString(args.content, 'content', 'dfmcp_write_file');

  const runRoot = requireRunRoot(config, 'dfmcp_write_file');
  const dirs = initRunDirectories({ runRoot });
  const role = String(config?.seatRole || '').trim().toLowerCase();

  let baseDir;
  if (role === 'spec-auditor') {
    baseDir = path.join(dirs.auditorRootDir, `stage-${args.stage}`, 'checks');
  } else {
    const builderWorktreeDir = path.join(dirs.worktreesDir, `stage-${args.stage}-builder`);
    if (!fs.existsSync(builderWorktreeDir)) {
      return toolJsonResult({
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage: args.stage,
        error: `Stage ${args.stage} builder worktree does not exist yet. Wait for Coordinator to call dfmcp_prepare(${args.stage}).`,
      });
    }
    baseDir = path.join(builderWorktreeDir, `stage-${args.stage}`);
  }

  let rawRel = args.path.trim().replace(/\\/g, '/');
  if (rawRel.includes('\0') || rawRel.startsWith('/') || /^[a-zA-Z]:/.test(rawRel)) {
    return toolJsonResult({
      ok: false,
      code: 'INVALID_PATH',
      stage: args.stage,
      error: `dfmcp_write_file: path must be relative to your stage directory (got "${args.path}")`,
    });
  }
  while (rawRel.startsWith('./')) {
    rawRel = rawRel.slice(2);
  }
  if (role !== 'spec-auditor' && rawRel.startsWith(`stage-${args.stage}/`)) {
    rawRel = rawRel.slice(`stage-${args.stage}/`.length);
  }
  if (role === 'spec-auditor' && rawRel.startsWith('checks/')) {
    rawRel = rawRel.slice('checks/'.length);
  }

  const segments = rawRel.split('/');
  if (
    segments.length === 0
    || segments.some((seg) => !seg || seg === '.' || seg === '..' || seg === '.git')
  ) {
    return toolJsonResult({
      ok: false,
      code: 'INVALID_PATH',
      stage: args.stage,
      error: `dfmcp_write_file: invalid or disallowed path "${args.path}" (no "..", empty segments, or ".git")`,
    });
  }

  const normalizedRel = segments.join('/');
  if (role !== 'spec-auditor' && /^stage-\d+-spec\.md$/i.test(path.posix.basename(normalizedRel))) {
    return toolJsonResult({
      ok: false,
      code: 'INVALID_PATH',
      stage: args.stage,
      error: `dfmcp_write_file: do not create "${normalizedRel}" inside stage-${args.stage}/; read the real spec provided by Coordinator.`,
    });
  }

  const resolvedBase = path.resolve(baseDir);
  const targetPath = path.resolve(resolvedBase, normalizedRel);
  if (targetPath !== resolvedBase && !targetPath.startsWith(resolvedBase + path.sep)) {
    return toolJsonResult({
      ok: false,
      code: 'INVALID_PATH',
      stage: args.stage,
      error: `dfmcp_write_file: path "${args.path}" escapes target directory`,
    });
  }

  atomicWriteFileSync(targetPath, args.content);

  return toolJsonResult({
    ok: true,
    stage: args.stage,
    path: normalizedRel,
    full_path: targetPath,
    bytes: Buffer.byteLength(args.content, 'utf8'),
  });
}

async function handleCommit(args, config) {
  assertAllowedKeys(args, ['stage', 'summary'], 'dfmcp_commit');
  assertStage(args.stage, 'dfmcp_commit');
  assertNonEmptyString(args.summary, 'summary', 'dfmcp_commit');

  const runRoot = requireRunRoot(config, 'dfmcp_commit');
  const dirs = initRunDirectories({ runRoot });
  const committed = commitStageCandidate({
    resultDir: dirs.resultDir,
    scratchDir: dirs.scratchDir,
    stage: args.stage,
    message: args.summary,
  });

  return toolJsonResult({
    ok: true,
    stage: args.stage,
    commit_sha: committed.commitSha,
    branch: committed.branch,
    changed_files: committed.changedFiles,
    next_action: `Send commit_sha=${committed.commitSha} directly to the Verifier seat's exact @handle via jam_send (NOT to Coordinator) so Verifier runs dfmcp_verify immediately.`,
  });
}

async function handleRegisterTests(args, config) {
  assertAllowedKeys(args, ['stage', 'clauses_count'], 'dfmcp_register_tests');
  assertStage(args.stage, 'dfmcp_register_tests');
  if (!Number.isInteger(args.clauses_count) || args.clauses_count < 1) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      error: 'clauses_count must be an integer >= 1',
    });
  }

  const runRoot = requireRunRoot(config, 'dfmcp_register_tests');
  const dirs = initRunDirectories({ runRoot });
  const auditorChecksDir = path.join(dirs.auditorRootDir, `stage-${args.stage}`, 'checks');
  const targetChecksDir = path.join(dirs.checksDir, `stage-${args.stage}`);

  const auditorPyFiles = listPythonFilesRelative(auditorChecksDir);
  const auditorTestFiles = filterTestPyFiles(auditorPyFiles);

  let sourceDir = null;
  let sourcePyFiles = [];
  let sourceTestFiles = [];

  if (auditorTestFiles.length > 0) {
    sourceDir = auditorChecksDir;
    sourcePyFiles = auditorPyFiles;
    sourceTestFiles = auditorTestFiles;
  } else {
    const existingPyFiles = listPythonFilesRelative(targetChecksDir);
    const existingTestFiles = filterTestPyFiles(existingPyFiles);
    if (existingTestFiles.length > 0) {
      sourceDir = targetChecksDir;
      sourcePyFiles = existingPyFiles;
      sourceTestFiles = existingTestFiles;
    }
  }

  if (!sourceDir || sourceTestFiles.length === 0) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      error: `ACTION_REQUIRED: No test_*.py files found in ${auditorChecksDir} or ${targetChecksDir}. YOU (Spec-Auditor) must write pytest tests yourself using dfmcp_write_file({ stage: ${args.stage}, path: "test_stage_${args.stage}.py", content: "..." }) with httpx.Client and os.environ["BASE_URL"], then call dfmcp_register_tests again. Do not hand off until registration succeeds.`,
    });
  }

  if (!hasDefTest(sourceDir, sourceTestFiles)) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      error: `Test files in ${sourceDir} must contain at least one synchronous "def test_" definition`,
    });
  }

  let totalTestDefs = 0;
  let totalAsserts = 0;
  let usesBaseUrl = false;

  for (const rel of sourceTestFiles) {
    const content = fs.readFileSync(path.join(sourceDir, rel), 'utf8');
    if (/\basync\s+def\s+test_|pytest\.mark\.asyncio/.test(content)) {
      return toolJsonResult({
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage: args.stage,
        error: `ACTION_REQUIRED: ${rel} uses async def / pytest.mark.asyncio, which is NOT supported (pytest-asyncio is not installed in the runner). Rewrite ${path.join(sourceDir, rel)} using SYNCHRONOUS def test_*() functions with httpx.Client and concurrent.futures.ThreadPoolExecutor, then call dfmcp_register_tests again.`,
      });
    }
    if (!/\bplaywright\b/.test(content) && /\b(?:resp|response|res|r)\.status\b(?!_code)/.test(content)) {
      return toolJsonResult({
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage: args.stage,
        error: `ACTION_REQUIRED: ${rel} uses .status on an httpx response, which raises AttributeError. httpx uses .status_code (NOT .status)! Replace .status with .status_code in ${path.join(sourceDir, rel)} and call dfmcp_register_tests again.`,
      });
    }
    if (/\bpage\.status\b/.test(content)) {
      return toolJsonResult({
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage: args.stage,
        error: `ACTION_REQUIRED: ${rel} uses page.status, which raises AttributeError in Playwright (use resp = page.goto(...); resp.status, or remove Playwright if the stage is API-only). Fix ${path.join(sourceDir, rel)} and call dfmcp_register_tests again.`,
      });
    }
    if (/\bpytest\.skip\s*\(/.test(content)) {
      return toolJsonResult({
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage: args.stage,
        error: `ACTION_REQUIRED: ${rel} uses pytest.skip(...), which can turn failing or broken UI checks into false passes. Remove pytest.skip(...) and try/except swallowers in ${path.join(sourceDir, rel)} so assertions actually run and fail loudly, then call dfmcp_register_tests again.`,
      });
    }
    if (/\bexpect\s*\(/.test(content) && !/(?:from\s+playwright\.sync_api\s+import\b[^\n]*\bexpect\b|import\s+[^\n]*\bexpect\b)/.test(content)) {
      return toolJsonResult({
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage: args.stage,
        error: `ACTION_REQUIRED: ${rel} calls expect(...) without importing expect from playwright.sync_api. Import "from playwright.sync_api import sync_playwright, expect" in ${path.join(sourceDir, rel)} and call dfmcp_register_tests again.`,
      });
    }
    totalTestDefs += (content.match(/^\s*def\s+test_\w+\s*\(/gm) || []).length;
    totalAsserts += (content.match(/\bassert\b/g) || []).length;
    if (/\b(?:BASE_URL|base_url)\b/.test(content)) {
      usesBaseUrl = true;
    }
  }

  if (totalTestDefs < 2 || totalAsserts < 3 || !usesBaseUrl) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      error: `ACTION_REQUIRED: Test suite in ${sourceDir} is too thin (found ${totalTestDefs} def test_ functions, ${totalAsserts} assert statements, usesBaseUrl=${usesBaseUrl}). Write at least 2 synchronous def test_*() functions with at least 3 assert statements exercising real HTTP endpoints via os.environ["BASE_URL"], then call dfmcp_register_tests again.`,
    });
  }

  const pyCompileEnv = { ...process.env };
  delete pyCompileEnv.PYTHONHOME;
  delete pyCompileEnv.PYTHONPATH;
  try {
    execFileSync(
      'python3',
      ['-B', '-m', 'py_compile', ...sourcePyFiles.map((rel) => path.join(sourceDir, rel))],
      {
        encoding: 'utf8',
        env: pyCompileEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    const syntaxDetail = String(err.stderr || err.stdout || err.message).trim();
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      error: `ACTION_REQUIRED: Python syntax error in ${sourceDir} (${syntaxDetail}). Rewrite the failing test file cleanly using Python '#' comments only via dfmcp_write_file, then call dfmcp_register_tests again.`,
    });
  }

  if (path.resolve(sourceDir) !== path.resolve(targetChecksDir)) {
    syncPyFiles(sourceDir, targetChecksDir, sourcePyFiles);
  }

  const registeredPyFiles = listPythonFilesRelative(targetChecksDir);
  const registeredTestFiles = filterTestPyFiles(registeredPyFiles);
  const specTestsSha256 = computeFilesSha256(targetChecksDir, registeredPyFiles);

  withStageStateLock(dirs.scratchDir, args.stage, () => {
    const prevState = readStageState(dirs.scratchDir, args.stage) || {};
    const nextState = {
      ...prevState,
      stage: args.stage,
      clauses_count: args.clauses_count,
      test_files: registeredTestFiles,
      spec_tests_sha256: specTestsSha256,
      registered_at: new Date().toISOString(),
      verifications: prevState.verifications && typeof prevState.verifications === 'object'
        ? prevState.verifications
        : {},
    };
    writeStageState(dirs.scratchDir, args.stage, nextState);
  });

  const wsMetaPath = path.join(dirs.scratchDir, `stage-${args.stage}-workspace.json`);
  let builderCommitSha = null;
  if (fs.existsSync(wsMetaPath)) {
    try {
      const wsMeta = JSON.parse(fs.readFileSync(wsMetaPath, 'utf8'));
      const branchHead = git(dirs.resultDir, ['rev-parse', '--verify', `builder/stage-${args.stage}`], { allowFail: true });
      if (branchHead && branchHead !== wsMeta.baseCommitSha) {
        builderCommitSha = branchHead;
      }
    } catch {
      // ignore metadata read errors
    }
  }

  return toolJsonResult({
    ok: true,
    stage: args.stage,
    clauses_count: args.clauses_count,
    test_files: registeredTestFiles,
    spec_tests_sha256: specTestsSha256,
    ...(builderCommitSha ? {
      builder_commit_sha: builderCommitSha,
      next_action: `Builder ALREADY committed ${builderCommitSha} for Stage ${args.stage}! Send BOTH commit_sha=${builderCommitSha} and spec_tests_sha256=${specTestsSha256} directly to the Verifier seat via jam_send so Verifier runs dfmcp_verify immediately.`,
    } : {}),
  });
}

async function handleVerify(args, config) {
  assertAllowedKeys(args, ['stage', 'commit_sha', 'spec_tests_sha256'], 'dfmcp_verify');
  assertStage(args.stage, 'dfmcp_verify');
  assertNonEmptyString(args.commit_sha, 'commit_sha', 'dfmcp_verify');

  const runRoot = requireRunRoot(config, 'dfmcp_verify');
  const dirs = initRunDirectories({ runRoot });
  const state = readStageState(dirs.scratchDir, args.stage);

  if (
    !state
    || typeof state.spec_tests_sha256 !== 'string'
    || state.spec_tests_sha256.length === 0
    || !Array.isArray(state.test_files)
    || state.test_files.length === 0
  ) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      commit_sha: args.commit_sha,
      error: `WAIT_FOR_AUDITOR: Stage ${args.stage} has no registered spec tests yet (Spec-Auditor has not called dfmcp_register_tests). Send at most ONE brief reminder to Spec-Auditor (if not already sent) and do NOT retry in a loop — wait until Spec-Auditor or Coordinator sends spec_tests_sha256, reply 'Waiting for Spec-Auditor.' now and end your turn.`,
    });
  }

  const stageChecksDir = path.join(dirs.checksDir, `stage-${args.stage}`);
  const onDiskTestFiles = filterTestPyFiles(listPythonFilesRelative(stageChecksDir));
  if (onDiskTestFiles.length === 0) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      commit_sha: args.commit_sha,
      error: `Registered test files are missing from ${stageChecksDir}.`,
    });
  }

  const resolvedSha = git(dirs.resultDir, ['rev-parse', '--verify', `${args.commit_sha}^{commit}`], {
    allowFail: true,
  });
  const latestBranchHead = git(dirs.resultDir, ['rev-parse', '--verify', `builder/stage-${args.stage}`], {
    allowFail: true,
  });
  const wsMetaPath = path.join(dirs.scratchDir, `stage-${args.stage}-workspace.json`);
  let baseCommitSha = null;
  if (fs.existsSync(wsMetaPath)) {
    try {
      baseCommitSha = JSON.parse(fs.readFileSync(wsMetaPath, 'utf8')).baseCommitSha || null;
    } catch {
      // ignore metadata read errors
    }
  }
  const hasNewerBuilderCommit = Boolean(
    latestBranchHead
    && latestBranchHead !== baseCommitSha
    && latestBranchHead !== resolvedSha,
  );

  if (!resolvedSha) {
    if (hasNewerBuilderCommit) {
      return toolJsonResult({
        ok: false,
        code: 'INVALID_COMMIT',
        stage: args.stage,
        commit_sha: args.commit_sha,
        latest_builder_commit_sha: latestBranchHead,
        error: `ACTION_REQUIRED: Commit ${args.commit_sha} does not exist, but Builder ALREADY committed ${latestBranchHead} on builder/stage-${args.stage}. Call dfmcp_verify(stage=${args.stage}, commit_sha="${latestBranchHead}") right now!`,
      });
    }
    const looksLikeSpecHash = args.commit_sha === state.spec_tests_sha256 || args.commit_sha.length === 64;
    return toolJsonResult({
      ok: false,
      code: 'INVALID_COMMIT',
      stage: args.stage,
      commit_sha: args.commit_sha,
      error: looksLikeSpecHash
        ? `WAIT_FOR_BUILDER: ${args.commit_sha} is spec_tests_sha256 (NOT a Builder git commit_sha). Do NOT message Spec-Auditor and do NOT call dfmcp_verify again until Builder sends a 40-char git commit_sha from dfmcp_commit. Reply 'Waiting for Builder.' now and end your turn.`
        : `Commit ${args.commit_sha} does not exist in ${dirs.resultDir}. Wait for Builder to send a real 40-char commit_sha from dfmcp_commit.`,
    });
  }

  const specTestsSha256 = state.spec_tests_sha256;
  const existingVerdict = state.verifications?.[verdictKey(resolvedSha, specTestsSha256)];
  if (existingVerdict && existingVerdict.ok === true) {
    const alreadySealed = Boolean(state.sealed?.tag && state.sealed?.candidate_commit_sha === resolvedSha);
    return toolJsonResult({
      ...existingVerdict,
      cached: true,
      ...(alreadySealed ? { already_sealed: true } : {}),
      next_action: alreadySealed
        ? `Stage ${args.stage} is ALREADY sealed (${state.sealed.tag}, main=${state.sealed.main_commit_sha}). Do NOT call dfmcp_seal again; notify Coordinator only if needed, then reply 'Done.'.`
        : `Verification PASSED for Stage ${args.stage}! Immediately call dfmcp_seal(stage=${args.stage}, commit_sha="${resolvedSha}", spec_tests_sha256="${specTestsSha256}") now, then notify Coordinator.`,
    });
  }
  if (existingVerdict && existingVerdict.ok === false) {
    if (hasNewerBuilderCommit) {
      return toolJsonResult({
        ok: false,
        code: 'STALE_COMMIT',
        stage: args.stage,
        commit_sha: resolvedSha,
        latest_builder_commit_sha: latestBranchHead,
        spec_tests_sha256: specTestsSha256,
        error: `ACTION_REQUIRED: ${resolvedSha} is a stale already-failed commit, but Builder ALREADY committed a newer commit ${latestBranchHead} on builder/stage-${args.stage}. Call dfmcp_verify(stage=${args.stage}, commit_sha="${latestBranchHead}") right now!`,
      });
    }
    return toolJsonResult({
      ok: false,
      code: 'ALREADY_FAILED',
      stage: args.stage,
      commit_sha: resolvedSha,
      spec_tests_sha256: specTestsSha256,
      failure_phase: existingVerdict.failure_phase,
      error: `ALREADY_FAILED: You already verified commit ${resolvedSha} against tests ${specTestsSha256} and it failed (${existingVerdict.failure_phase}). Do NOT call dfmcp_verify or dfmcp_seal again until Builder sends a NEW commit_sha or Spec-Auditor updates tests. Reply 'Done.' now and end your turn.`,
      distilled_logs: existingVerdict.distilled_logs,
    });
  }

  const tmpWorktree = fs.mkdtempSync(path.join(os.tmpdir(), `df-verify-s${args.stage}-`));
  let isolatedRes = null;
  let officialRes = null;

  try {
    git(dirs.resultDir, ['worktree', 'add', '--detach', tmpWorktree, resolvedSha]);
    const stageDir = path.join(tmpWorktree, `stage-${args.stage}`);

    isolatedRes = await runIsolatedServiceGate({
      stageDir,
      stage: args.stage,
      checksRootDir: dirs.checksDir,
    });

    if (isolatedRes.ok && config.track && config.harnessRoot) {
      const outDir = path.join(
        dirs.logsDir,
        `harness-stage-${args.stage}-${resolvedSha.slice(0, 12)}-${Date.now()}`,
      );
      officialRes = await runOfficialHarnessGate({
        harnessRoot: config.harnessRoot,
        pythonBin: config.harnessPython || 'python3',
        track: config.track,
        resultDir: tmpWorktree,
        stage: args.stage,
        outDir,
      });
    }
  } finally {
    chmodRecursiveWritable(tmpWorktree);
    git(dirs.resultDir, ['worktree', 'remove', '--force', tmpWorktree], { allowFail: true });
    fs.rmSync(tmpWorktree, { recursive: true, force: true });
    git(dirs.resultDir, ['worktree', 'prune'], { allowFail: true });
  }

  const ok = Boolean(isolatedRes?.ok) && (officialRes ? Boolean(officialRes.ok) : true);
  let failurePhase = isolatedRes?.failurePhase || null;
  if (isolatedRes?.ok && officialRes && !officialRes.ok) {
    failurePhase = 'official_harness';
  }

  let distilledLogs = '';
  if (!ok) {
    const textParts = [];
    if (isolatedRes?.error) textParts.push(isolatedRes.error);
    for (const suite of isolatedRes?.suites || []) {
      if (!suite.passed) {
        if (suite.stdout) textParts.push(suite.stdout);
        if (suite.stderr) textParts.push(suite.stderr);
      }
    }
    if (officialRes && !officialRes.ok) {
      for (const stageLog of Object.values(officialRes.logsByStage || {})) {
        if (stageLog) textParts.push(stageLog);
      }
      if (officialRes.stdout) textParts.push(officialRes.stdout);
      if (officialRes.stderr) textParts.push(officialRes.stderr);
    }
    distilledLogs = distillFailureLogs({
      text: textParts.join('\n'),
      containerLogs: isolatedRes?.containerLogs || '',
      maxLines: 25,
    });
  }

  const suitesSummary = (isolatedRes?.suites || []).map((s) => ({
    stage: s.stage,
    passed: s.passed,
    exit_code: s.exitCode,
    duration_ms: s.durationMs,
  }));

  const officialSummary = officialRes
    ? {
      ok: officialRes.ok,
      exit_code: officialRes.exitCode,
      claimed_stage: officialRes.claimedStage,
      overshoot: officialRes.overshoot,
      report_path: officialRes.reportPath,
    }
    : null;

  const verdictRecord = {
    ok,
    stage: args.stage,
    commit_sha: resolvedSha,
    spec_tests_sha256: specTestsSha256,
    verified_at: new Date().toISOString(),
    network_isolated: Boolean(isolatedRes?.networkIsolated),
    health_ready_ms: isolatedRes?.healthReadyMs ?? null,
    failure_phase: failurePhase,
    suites: suitesSummary,
    official_harness: officialSummary,
    distilled_logs: distilledLogs,
  };

  withStageStateLock(dirs.scratchDir, args.stage, () => {
    const latestState = readStageState(dirs.scratchDir, args.stage) || state;
    const verifications = latestState.verifications && typeof latestState.verifications === 'object'
      ? { ...latestState.verifications }
      : {};
    verifications[verdictKey(resolvedSha, specTestsSha256)] = verdictRecord;
    writeStageState(dirs.scratchDir, args.stage, {
      ...latestState,
      verifications,
    });
  });

  return toolJsonResult({
    ...verdictRecord,
    next_action: ok
      ? `Verification PASSED for Stage ${args.stage}! Immediately call dfmcp_seal(stage=${args.stage}, commit_sha="${resolvedSha}", spec_tests_sha256="${specTestsSha256}") now, then notify Coordinator.`
      : `Verification FAILED (${failurePhase}) for Stage ${args.stage}! Immediately call jam_send to Builder's exact @handle with failure_phase="${failurePhase}" and the verbatim distilled_logs (or escalate to Coordinator on 3rd consecutive failure), then reply 'Done.'.`,
  });
}

async function handleSeal(args, config) {
  assertAllowedKeys(args, ['stage', 'commit_sha', 'spec_tests_sha256'], 'dfmcp_seal');
  assertStage(args.stage, 'dfmcp_seal');
  assertNonEmptyString(args.commit_sha, 'commit_sha', 'dfmcp_seal');
  assertNonEmptyString(args.spec_tests_sha256, 'spec_tests_sha256', 'dfmcp_seal');

  const runRoot = requireRunRoot(config, 'dfmcp_seal');
  const dirs = initRunDirectories({ runRoot });

  const resolvedSha = git(dirs.resultDir, ['rev-parse', '--verify', `${args.commit_sha}^{commit}`], {
    allowFail: true,
  });
  if (!resolvedSha) {
    return toolJsonResult({
      ok: false,
      code: 'PROOF_REQUIRED',
      stage: args.stage,
      commit_sha: args.commit_sha,
      spec_tests_sha256: args.spec_tests_sha256,
      error: `Commit ${args.commit_sha} does not exist or has no passing verification record.`,
    });
  }

  const state = readStageState(dirs.scratchDir, args.stage);
  const followUp = args.stage < 4
    ? `starts Stage ${args.stage + 1}`
    : 'confirms all stages are complete';

  if (state?.sealed?.tag && (state.sealed.main_commit_sha || state.sealed.mainCommitSha)) {
    const sealedMain = state.sealed.main_commit_sha || state.sealed.mainCommitSha;
    const sealedCand = state.sealed.candidate_commit_sha || resolvedSha;
    return toolJsonResult({
      ok: true,
      already_sealed: true,
      stage: args.stage,
      main_commit_sha: sealedMain,
      candidate_commit_sha: sealedCand,
      tag: state.sealed.tag,
      next_action: `Stage ${args.stage} is ALREADY SEALED (${state.sealed.tag}, main=${sealedMain})! Do NOT seal again; send ONE jam_send to Coordinator's exact @handle if not already notified so Coordinator ${followUp}, then reply 'Done.'.`,
    });
  }

  const record = state?.verifications?.[verdictKey(resolvedSha, args.spec_tests_sha256)];
  if (!record || record.ok !== true) {
    return toolJsonResult({
      ok: false,
      code: 'PROOF_REQUIRED',
      stage: args.stage,
      commit_sha: resolvedSha,
      spec_tests_sha256: args.spec_tests_sha256,
      error: `No passing dfmcp_verify record for exact pair (${resolvedSha}, ${args.spec_tests_sha256}).`,
    });
  }

  let sealed;
  try {
    sealed = sealStageToMain({
      resultDir: dirs.resultDir,
      scratchDir: dirs.scratchDir,
      stage: args.stage,
      commitSha: resolvedSha,
    });
  } catch (err) {
    const msg = err?.message || String(err);
    const isHygiene = msg.includes('SEAL_HYGIENE_FAILED');
    return toolJsonResult({
      ok: false,
      code: isHygiene ? 'SEAL_HYGIENE_FAILED' : 'SEAL_FAILED',
      stage: args.stage,
      commit_sha: resolvedSha,
      spec_tests_sha256: args.spec_tests_sha256,
      error: msg,
      next_action: `Sealing failed for Stage ${args.stage}. Send ONE concise jam_send to Builder's exact @handle with this error so Builder fixes it using dfmcp_write_file and calls dfmcp_commit, then reply 'Done.'.`,
    });
  }

  withStageStateLock(dirs.scratchDir, args.stage, () => {
    const latestState = readStageState(dirs.scratchDir, args.stage) || state || {};
    writeStageState(dirs.scratchDir, args.stage, {
      ...latestState,
      sealed: {
        mainCommitSha: sealed.mainCommitSha,
        main_commit_sha: sealed.mainCommitSha,
        candidate_commit_sha: sealed.candidateCommitSha,
        tag: sealed.tag,
        spec_tests_sha256: args.spec_tests_sha256,
        sealed_at: new Date().toISOString(),
      },
    });
  });

  const memoryPath = path.join(dirs.scratchDir, 'MEMORY.md');
  const existingMemory = fs.existsSync(memoryPath)
    ? fs.readFileSync(memoryPath, 'utf8')
    : '# Dark Factory Memory\n\n';
  const entry = `- Stage ${args.stage} sealed: main=${sealed.mainCommitSha.slice(0, 12)} candidate=${sealed.candidateCommitSha.slice(0, 12)} tag=${sealed.tag} tests=${args.spec_tests_sha256.slice(0, 12)} (${new Date().toISOString()})\n`;
  const separator = existingMemory.endsWith('\n') || existingMemory.length === 0 ? '' : '\n';
  atomicWriteFileSync(memoryPath, `${existingMemory}${separator}${entry}`);

  return toolJsonResult({
    ok: true,
    stage: args.stage,
    main_commit_sha: sealed.mainCommitSha,
    candidate_commit_sha: sealed.candidateCommitSha,
    tag: sealed.tag,
    next_action: `Stage ${args.stage} is SEALED (${sealed.tag}, main=${sealed.mainCommitSha})! Immediately send ONE jam_send to Coordinator's exact @handle (NOT Builder) reporting tag=${sealed.tag} and main_commit_sha=${sealed.mainCommitSha} so Coordinator ${followUp}, then reply 'Done.'.`,
  });
}

export async function handleToolCall(params, config) {
  const name = params?.name;
  const args = params?.arguments ?? {};
  const role = String(config?.seatRole || '').trim().toLowerCase();
  if (role && role !== 'all' && ROLE_ALLOWED_TOOLS[role]) {
    if (!ROLE_ALLOWED_TOOLS[role].includes(name)) {
      return toolJsonResult({
        ok: false,
        code: 'ROLE_FORBIDDEN',
        role,
        tool: String(name),
        allowed_tools: ROLE_ALLOWED_TOOLS[role],
        error: `Seat role '${role}' is not allowed to call '${String(name)}'. Allowed tools: ${ROLE_ALLOWED_TOOLS[role].join(', ')}`,
      });
    }
  }
  switch (name) {
    case 'dfmcp_prepare':
      return handlePrepare(args, config);
    case 'dfmcp_write_file':
      return handleWriteFile(args, config);
    case 'dfmcp_commit':
      return handleCommit(args, config);
    case 'dfmcp_register_tests':
      return handleRegisterTests(args, config);
    case 'dfmcp_verify':
      return handleVerify(args, config);
    case 'dfmcp_seal':
      return handleSeal(args, config);
    default:
      throw new Error(`Unknown tool: ${String(name)}`);
  }
}

function startStdioServer() {
  const config = parseConfig(process.argv.slice(2), process.env);
  let useContentLength = false;
  let buffer = Buffer.alloc(0);
  let inFlight = 0;
  let stdinEnded = false;

  function maybeExit() {
    if (stdinEnded && inFlight === 0) {
      process.exit(0);
    }
  }

  function send(payload) {
    const json = JSON.stringify(payload);
    if (useContentLength) {
      const body = Buffer.from(json, 'utf8');
      const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
      process.stdout.write(Buffer.concat([header, body]));
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  function sendResult(id, result) {
    send({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message) {
    send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  async function dispatchMessage(rawText) {
    inFlight += 1;
    try {
      let msg;
      try {
        msg = JSON.parse(rawText);
      } catch (err) {
        process.stderr.write(`[dark-factory-mcp] JSON parse error: ${err.message}\n`);
        return;
      }

      if (msg.id === undefined || msg.id === null) {
        return;
      }

      try {
        switch (msg.method) {
          case 'initialize': {
            const protocolVersion = msg.params?.protocolVersion || DEFAULT_PROTOCOL_VERSION;
            sendResult(msg.id, {
              protocolVersion,
              capabilities: { tools: {} },
              serverInfo: SERVER_INFO,
            });
            break;
          }
          case 'ping': {
            sendResult(msg.id, {});
            break;
          }
          case 'tools/list': {
            sendResult(msg.id, { tools: getToolsForRole(config.seatRole) });
            break;
          }
          case 'tools/call': {
            const result = await handleToolCall(msg.params, config);
            sendResult(msg.id, result);
            break;
          }
          default: {
            sendError(msg.id, -32601, `Method not found: ${String(msg.method)}`);
          }
        }
      } catch (err) {
        if (msg.method === 'tools/call') {
          sendResult(msg.id, {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message }) }],
          });
        } else {
          sendError(msg.id, -32603, err.message);
        }
      }
    } finally {
      inFlight -= 1;
      maybeExit();
    }
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      const preview = buffer.subarray(0, 64).toString('ascii');
      if (/^Content-Length:/i.test(preview)) {
        useContentLength = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerStr = buffer.subarray(0, headerEnd).toString('ascii');
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number(match[1]);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + length) return;
        const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
        buffer = buffer.subarray(bodyStart + length);
        void dispatchMessage(body);
      } else {
        const nlIndex = buffer.indexOf('\n');
        if (nlIndex === -1) return;
        const line = buffer.subarray(0, nlIndex).toString('utf8').trim();
        buffer = buffer.subarray(nlIndex + 1);
        if (line.length > 0) {
          void dispatchMessage(line);
        }
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drainBuffer();
  });

  process.stdin.on('end', () => {
    stdinEnded = true;
    maybeExit();
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startStdioServer();
}
