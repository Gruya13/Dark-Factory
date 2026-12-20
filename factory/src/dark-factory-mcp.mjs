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
  restoreStageWorktreeToCommit,
  sealStageToMain,
} from './stage-workspace.mjs';
import {
  DEFAULT_BUILD_TIMEOUT_SEC,
  DEFAULT_HEALTH_TIMEOUT_SEC,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_OFFICIAL_TIMEOUT_SEC,
  DEFAULT_START_TIMEOUT_SEC,
  DEFAULT_SUITE_TIMEOUT_SEC,
  DEFAULT_TOTAL_VERIFY_TIMEOUT_SEC,
  GATE_RESULT_CODES,
  reconcileDockerResources,
  runIsolatedServiceGate,
  runOfficialHarnessGate,
} from './docker-offline-gate.mjs';
import { diagnoseFailure, sanitizeSecrets } from './log-distiller.mjs';
import { appendStageMemory } from './memory-channel.mjs';
import {
  RESULT_CODES,
  STAGE_STATES,
  bindingDigest,
  computeInputBinding,
  createInitialStageState,
  getAllowedActions,
  isProofValidForBinding,
  normalizeCumulativeDigests,
  sha256Hex,
  transition,
  verdictKey,
} from './stage-state-machine.mjs';
import { appendEvent } from './event-log.mjs';
import {
  loadSpecManifest,
  specManifestPath,
  specTextMatchesCanonical,
  validateStageAgainstManifest,
} from './spec-manifest.mjs';
import { validateAuditorTestSuite } from './code-quality-gate.mjs';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'dark-factory-mcp', version: '0.2.0' };
const DEFAULT_MAX_RECOVERIES = 3;
const DEFAULT_MAX_STAGES = 4;
const MAX_ALLOWED_STAGE = 8;
const activeSeals = new Set();

export const AUDITOR_GATE_CONTRACT = Object.freeze({
  execution_model: 'single_shared_container_no_restart',
  rules: [
    'One shared service container is started for the entire internal gate verification run; cumulative suites stage-1..stage-N run sequentially against that same running instance.',
    'No automatic container restart or SIGKILL happens between tests or between stage suites in internal mode (official harness tracks that test restart/SIGKILL handle it separately via harness/control.py); never block waiting on an external restart hook.',
    'Every test must be self-contained and state-independent: use unique identifiers per test and never assume an empty store or fresh process from earlier tests or earlier stage suites.',
    'Never assume an undocumented /reset endpoint unless explicitly defined in the specification.',
    'Use synchronous def test_* functions with httpx.Client (.status_code, never .status) and explicit assertions (no pytest.skip or swallowed exceptions).',
    'Both --implementation-stage and the pytest fixture implementation_stage are exposed at runtime (defaulting to the stage under verification). For stage > 1, if the Stage N specification explicitly relaxes or supersedes a rule enforced by a frozen earlier stage suite k < stage, declare ONLY those superseded node IDs in Stage N superseded_tests.json (e.g. {"superseded":[{"stage":1,"nodeid":"test_stage_1.py::test_old_rule","reason":"Stage N spec relaxes ..."}]}) via dfmcp_write_file and cover the new rule in test_stage_N.py.',
    'When a specification sets a response deadline or concurrency target, keep populated latency and concurrency tests representative yet concise so each suite finishes well inside the 180s internal per-suite timeout, and measure individual response times (reporting the slowest case).',
  ],
});

export const TOOLS = [
  {
    name: 'dfmcp_prepare',
    description: 'Initialize run directories and idempotently prepare/resume isolated Builder worktree and blind Spec-Auditor workspace for Stage N.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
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
          maximum: 8,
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
          maximum: 8,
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
    description: 'Validate and register Stage N spec pytest files into immutable snapshots + scratch/checks/stage-<N>/ and record deterministic SHA-256.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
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
    description: 'Verify a frozen commit_sha in an isolated offline Docker gate with cumulative stage-1..N suites and record a proof-bound verdict.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          description: 'Stage number (1..4).',
        },
        commit_sha: {
          type: 'string',
          minLength: 4,
          description: 'Git commit SHA to verify.',
        },
        spec_tests_sha256: {
          type: 'string',
          minLength: 1,
          description: 'Optional registered SHA-256 digest of the Stage N spec test suite (validated if provided).',
        },
        spec_received_sha256: {
          type: 'string',
          minLength: 1,
          description: 'Optional SHA-256 digest of the Stage N specification read via dfmcp_read_spec (validated if provided).',
        },
      },
      required: ['stage', 'commit_sha'],
      additionalProperties: false,
    },
  },
  {
    name: 'dfmcp_seal',
    description: 'Seal a verified (commit_sha, spec_tests_sha256) pair onto main, create immutable stage-N-green tag, and update scratch/MEMORY.md.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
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
  {
    name: 'dfmcp_status',
    description: 'Return role-scoped context-recovery status (current stage, FSM state, artifact identifiers, verification progress, and allowed next actions).',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          description: 'Optional stage number (1..4); defaults to active or highest prepared stage.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dfmcp_read_spec',
    description: 'Read the persisted verbatim Stage N specification with deterministic code-point pagination and SHA-256 verification.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          description: 'Stage number (1..4).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Zero-based character offset (default 0).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 65536,
          description: 'Maximum characters per page (default 8192, max 65536).',
        },
      },
      required: ['stage'],
      additionalProperties: false,
    },
  },
  {
    name: 'dfmcp_complete_optimization',
    description: 'Close the post-verification optimization pass for Stage N without a new commit (no measurable objective, baseline already won on unseen inputs, or rolling back a failed optimization candidate to the verified baseline). Restores the stage worktree cleanly to the verified baseline commit so Verifier can seal immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        stage: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          description: 'Stage number (1..4).',
        },
        improved: {
          type: 'boolean',
          description: 'Must be false to retain/restore the verified baseline commit; to submit an improved version, call dfmcp_commit instead.',
        },
        summary: {
          type: 'string',
          minLength: 1,
          description: 'Concise summary of paired benchmark measurements, unseen-input result, or reason baseline was retained.',
        },
      },
      required: ['stage', 'improved', 'summary'],
      additionalProperties: false,
    },
  },
];

export const ROLE_ALLOWED_TOOLS = {
  coordinator: ['dfmcp_prepare', 'dfmcp_status', 'dfmcp_read_spec'],
  builder: ['dfmcp_write_file', 'dfmcp_commit', 'dfmcp_status', 'dfmcp_read_spec'],
  optimizer: ['dfmcp_write_file', 'dfmcp_commit', 'dfmcp_complete_optimization', 'dfmcp_status', 'dfmcp_read_spec'],
  'spec-auditor': ['dfmcp_write_file', 'dfmcp_register_tests', 'dfmcp_status', 'dfmcp_read_spec'],
  verifier: ['dfmcp_verify', 'dfmcp_seal', 'dfmcp_status', 'dfmcp_read_spec'],
};

function normalizeRole(seatRole) {
  return String(seatRole || '').trim().toLowerCase();
}

function isStrictRoleMode(config) {
  return Boolean(config?.strictRoles);
}

export function isAuthorizedRole(seatRole, strictRoles = false) {
  const role = normalizeRole(seatRole);
  if (!role || role === 'all') {
    return !strictRoles;
  }
  return Object.prototype.hasOwnProperty.call(ROLE_ALLOWED_TOOLS, role);
}

export function getToolsForRole(seatRole, { strictRoles = false } = {}) {
  const role = normalizeRole(seatRole);
  if (!role || role === 'all') {
    return strictRoles ? [] : TOOLS;
  }
  const allowed = ROLE_ALLOWED_TOOLS[role];
  if (!allowed) {
    return [];
  }
  const allowedSet = new Set(allowed);
  return TOOLS.filter((t) => allowedSet.has(t.name));
}

function parsePositiveInt(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

export function parseConfig(argv = process.argv.slice(2), env = process.env) {
  const cfg = {
    runRoot: env.DF_RUN_ROOT || '',
    scaffoldDir: env.DF_SCAFFOLD_DIR || '',
    specDir: env.DF_SPEC_DIR || '',
    track: env.DF_TRACK || '',
    harnessRoot: env.DF_HARNESS_ROOT || '',
    harnessPython: env.DF_HARNESS_PYTHON || 'python3',
    seatRole: normalizeRole(env.DF_SEAT_ROLE || ''),
    verificationMode: (env.DF_VERIFICATION_MODE || '').trim().toLowerCase(),
    buildTimeoutSec: parsePositiveInt(env.DF_BUILD_TIMEOUT_SEC, DEFAULT_BUILD_TIMEOUT_SEC),
    startTimeoutSec: parsePositiveInt(env.DF_START_TIMEOUT_SEC, DEFAULT_START_TIMEOUT_SEC),
    healthTimeoutSec: parsePositiveInt(env.DF_HEALTH_TIMEOUT_SEC, DEFAULT_HEALTH_TIMEOUT_SEC),
    suiteTimeoutSec: parsePositiveInt(env.DF_SUITE_TIMEOUT_SEC, DEFAULT_SUITE_TIMEOUT_SEC),
    officialTimeoutSec: parsePositiveInt(env.DF_OFFICIAL_TIMEOUT_SEC, DEFAULT_OFFICIAL_TIMEOUT_SEC),
    totalVerifyTimeoutSec: parsePositiveInt(env.DF_VERIFY_TIMEOUT_SEC, DEFAULT_TOTAL_VERIFY_TIMEOUT_SEC),
    heartbeatIntervalMs: parsePositiveInt(env.DF_HEARTBEAT_INTERVAL_MS, DEFAULT_HEARTBEAT_INTERVAL_MS),
    maxRecoveries: parsePositiveInt(env.DF_MAX_RECOVERIES, DEFAULT_MAX_RECOVERIES),
    maxStages: Math.min(MAX_ALLOWED_STAGE, Math.max(1, parsePositiveInt(env.DF_MAX_STAGES, DEFAULT_MAX_STAGES))),
    strictRoles: env.DF_STRICT_ROLES === '1' || env.NODE_ENV === 'production',
    specManifest: env.DF_SPEC_MANIFEST || '',
    allowInlineSpec: env.DF_ALLOW_INLINE_SPEC === '1',
    requireVerifierSpecRead: env.DF_REQUIRE_VERIFIER_SPEC_READ === '1',
    enableOptimizer: env.DF_ENABLE_OPTIMIZER === '1',
    optimizerMaxAttempts: parsePositiveInt(env.DF_OPTIMIZER_MAX_ATTEMPTS, 2),
  };

  const flagMap = {
    '--run-root': 'runRoot',
    '--scaffold-dir': 'scaffoldDir',
    '--spec-dir': 'specDir',
    '--spec-manifest': 'specManifest',
    '--track': 'track',
    '--harness-root': 'harnessRoot',
    '--harness-python': 'harnessPython',
    '--role': 'seatRole',
    '--verification-mode': 'verificationMode',
    '--build-timeout-sec': 'buildTimeoutSec',
    '--start-timeout-sec': 'startTimeoutSec',
    '--health-timeout-sec': 'healthTimeoutSec',
    '--suite-timeout-sec': 'suiteTimeoutSec',
    '--official-timeout-sec': 'officialTimeoutSec',
    '--verify-timeout-sec': 'totalVerifyTimeoutSec',
    '--heartbeat-ms': 'heartbeatIntervalMs',
    '--max-recoveries': 'maxRecoveries',
    '--max-stages': 'maxStages',
    '--optimizer-max-attempts': 'optimizerMaxAttempts',
  };

  const intKeys = new Set([
    'buildTimeoutSec',
    'startTimeoutSec',
    'healthTimeoutSec',
    'suiteTimeoutSec',
    'officialTimeoutSec',
    'totalVerifyTimeoutSec',
    'heartbeatIntervalMs',
    'maxRecoveries',
    'maxStages',
    'optimizerMaxAttempts',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict-roles') {
      cfg.strictRoles = true;
      continue;
    }
    if (arg === '--allow-inline-spec') {
      cfg.allowInlineSpec = true;
      continue;
    }
    if (arg === '--require-verifier-spec-read') {
      cfg.requireVerifierSpecRead = true;
      continue;
    }
    if (arg === '--enable-optimizer') {
      cfg.enableOptimizer = true;
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (flag in flagMap) {
        const key = flagMap[flag];
        cfg[key] = intKeys.has(key) ? parsePositiveInt(val, cfg[key]) : val;
      }
    } else if (arg in flagMap && i + 1 < argv.length) {
      const key = flagMap[arg];
      const val = argv[i + 1];
      cfg[key] = intKeys.has(key) ? parsePositiveInt(val, cfg[key]) : val;
      i += 1;
    }
  }

  cfg.seatRole = normalizeRole(cfg.seatRole);
  cfg.maxStages = Math.min(MAX_ALLOWED_STAGE, Math.max(1, parsePositiveInt(cfg.maxStages, DEFAULT_MAX_STAGES)));
  if (!cfg.verificationMode) {
    cfg.verificationMode = cfg.track ? 'official' : 'internal';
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

function chmodFilesReadOnlyKeepDirsWritable(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.chmodSync(targetPath, 0o755);
    for (const entry of fs.readdirSync(targetPath)) {
      chmodFilesReadOnlyKeepDirsWritable(path.join(targetPath, entry));
    }
  } else if (stat.isFile()) {
    fs.chmodSync(targetPath, 0o444);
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
  if (!Number.isInteger(stage) || stage < 1 || stage > MAX_ALLOWED_STAGE) {
    throw new Error(`${toolName}: stage must be an integer between 1 and ${MAX_ALLOWED_STAGE}`);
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

function readRawStageState(scratchDir, stage) {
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
        const rawPid = fs.readFileSync(lockPath, 'utf8').trim();
        const ownerPid = Number.parseInt(rawPid, 10);
        if (Number.isInteger(ownerPid) && ownerPid > 0) {
          if (!isPidAlive(ownerPid)) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
        } else {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 30_000) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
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
  if (fs.existsSync(destDir)) {
    chmodRecursiveWritable(destDir);
  }
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  for (const rel of relFiles) {
    const srcPath = path.join(srcDir, rel);
    const destPath = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
  }
}

const SUPERSEDED_TESTS_FILE = 'superseded_tests.json';

function listRegisteredCheckFiles(rootDir) {
  const files = listPythonFilesRelative(rootDir);
  const supersededPath = path.join(rootDir, SUPERSEDED_TESTS_FILE);
  if (fs.existsSync(supersededPath) && fs.statSync(supersededPath).isFile()) {
    files.push(SUPERSEDED_TESTS_FILE);
    files.sort(codePointSort);
  }
  return files;
}

function loadAndValidateSupersededTests(dirPath, stage, dirs = null) {
  if (!dirPath) return { ok: true, byStage: {}, entries: [] };
  const filePath = path.join(dirPath, SUPERSEDED_TESTS_FILE);
  if (!fs.existsSync(filePath)) {
    return { ok: true, byStage: {}, entries: [] };
  }
  if (!fs.statSync(filePath).isFile()) {
    return {
      ok: false,
      code: 'PRECONDITION_FAILED',
      error: `${SUPERSEDED_TESTS_FILE} must be a regular JSON file.`,
    };
  }
  if (stage <= 1) {
    return {
      ok: false,
      code: 'PRECONDITION_FAILED',
      error: `${SUPERSEDED_TESTS_FILE} is only allowed for stage > 1 to supersede earlier frozen stage tests.`,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      code: 'PRECONDITION_FAILED',
      error: `Invalid JSON in ${SUPERSEDED_TESTS_FILE}: ${err.message}`,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.superseded) || parsed.superseded.length === 0 || parsed.superseded.length > 20) {
    return {
      ok: false,
      code: 'PRECONDITION_FAILED',
      error: `${SUPERSEDED_TESTS_FILE} must be an object with a non-empty "superseded" array (1..20 entries).`,
    };
  }

  const byStage = {};
  const entries = [];
  const nodeidPattern = /^[A-Za-z0-9_./-]+\.py(?:::[A-Za-z0-9_[\].-]+)+$/;
  const seen = new Set();

  for (let i = 0; i < parsed.superseded.length; i += 1) {
    const item = parsed.superseded[i];
    if (!item || typeof item !== 'object') {
      return {
        ok: false,
        code: 'PRECONDITION_FAILED',
        error: `${SUPERSEDED_TESTS_FILE}[${i}] must be an object {stage, nodeid, reason}.`,
      };
    }
    const targetStage = item.stage;
    if (!Number.isInteger(targetStage) || targetStage < 1 || targetStage >= stage) {
      return {
        ok: false,
        code: 'PRECONDITION_FAILED',
        error: `${SUPERSEDED_TESTS_FILE}[${i}].stage must be an integer 1..${stage - 1} (cannot supersede current or future stages).`,
      };
    }
    const rawNodeid = typeof item.nodeid === 'string' ? item.nodeid.trim().replace(/^\.\//, '') : '';
    if (!nodeidPattern.test(rawNodeid) || rawNodeid.includes('..') || rawNodeid.startsWith('/')) {
      return {
        ok: false,
        code: 'PRECONDITION_FAILED',
        error: `${SUPERSEDED_TESTS_FILE}[${i}].nodeid "${item.nodeid}" must have format "<rel_test_file>.py::<test_name>".`,
      };
    }
    const reason = typeof item.reason === 'string' ? item.reason.trim() : '';
    if (reason.length < 10) {
      return {
        ok: false,
        code: 'PRECONDITION_FAILED',
        error: `${SUPERSEDED_TESTS_FILE}[${i}].reason must explain the later-stage override (>= 10 chars).`,
      };
    }

    if (dirs) {
      const kState = readRawStageState(dirs.scratchDir, targetStage);
      const kSnap = kState?.test_snapshot_dir && fs.existsSync(kState.test_snapshot_dir)
        ? kState.test_snapshot_dir
        : null;
      const kDir = kSnap || path.join(dirs.checksDir, `stage-${targetStage}`);
      const relPy = rawNodeid.split('::', 1)[0];
      const targetPyPath = path.resolve(kDir, relPy);
      if (!targetPyPath.startsWith(path.resolve(kDir) + path.sep) || !fs.existsSync(targetPyPath)) {
        return {
          ok: false,
          code: 'PRECONDITION_FAILED',
          error: `${SUPERSEDED_TESTS_FILE}[${i}].nodeid references missing file "${relPy}" in Stage ${targetStage}.`,
        };
      }
    }

    const dedupKey = `${targetStage}::${rawNodeid}`;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      const keyStr = String(targetStage);
      if (!byStage[keyStr]) byStage[keyStr] = [];
      byStage[keyStr].push(rawNodeid);
      entries.push({ stage: targetStage, nodeid: rawNodeid, reason });
    }
  }

  return { ok: true, byStage, entries };
}

function createImmutableTestSnapshot(checksDir, stage, specTestsSha256, srcDir, relFiles) {
  const snapshotDir = path.join(checksDir, 'snapshots', `stage-${stage}`, specTestsSha256);
  if (!fs.existsSync(snapshotDir)) {
    const stagingDir = path.join(checksDir, 'snapshots', `stage-${stage}`, `.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
    fs.mkdirSync(stagingDir, { recursive: true });
    for (const rel of relFiles) {
      const srcPath = path.join(srcDir, rel);
      const destPath = path.join(stagingDir, rel);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(srcPath, destPath);
    }
    chmodFilesReadOnlyKeepDirsWritable(stagingDir);
    try {
      fs.renameSync(stagingDir, snapshotDir);
    } catch (err) {
      chmodRecursiveWritable(stagingDir);
      fs.rmSync(stagingDir, { recursive: true, force: true });
      if (!fs.existsSync(snapshotDir)) throw err;
    }
  }
  return snapshotDir;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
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

function persistedSpecPath(scratchDir, stage) {
  return path.join(scratchDir, 'specs', `stage-${stage}.md`);
}

function verifierSpecReadPath(scratchDir, stage) {
  return path.join(scratchDir, 'spec-reads', `stage-${stage}.json`);
}

function readVerifierSpecReadRecord(scratchDir, stage) {
  const p = verifierSpecReadPath(scratchDir, stage);
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isVerifierSpecReviewed(scratchDir, stage, expectedSpecSha256) {
  if (!expectedSpecSha256) return false;
  const record = readVerifierSpecReadRecord(scratchDir, stage);
  return Boolean(
    record
    && record.verifier_read_complete === true
    && record.spec_sha256 === expectedSpecSha256,
  );
}

/**
 * Record paginated dfmcp_read_spec progress for the Verifier role separately from
 * stage-<N>-state.json so FSM state and event replay stay untouched.
 */
function recordVerifierSpecRead({
  scratchDir,
  stage,
  specSha,
  totalChars,
  boundedOffset,
  nextOffset,
  hasMore,
}) {
  const existing = readVerifierSpecReadRecord(scratchDir, stage);
  const prev = existing && existing.spec_sha256 === specSha ? existing : {};
  const prevMaxOffset = Number.isInteger(prev.max_offset_read) ? prev.max_offset_read : 0;
  const startedFromZero = Boolean(prev.started_from_zero) || boundedOffset === 0;
  // Require contiguous progress from offset 0 so skipping chunks cannot fake a full read.
  const canAdvance = boundedOffset === 0 || boundedOffset <= prevMaxOffset;
  const maxOffsetRead = canAdvance ? Math.max(prevMaxOffset, nextOffset) : prevMaxOffset;
  const verifierReadComplete = Boolean(prev.verifier_read_complete)
    || (startedFromZero && !hasMore && maxOffsetRead >= totalChars);

  const record = {
    stage,
    spec_sha256: specSha,
    total_chars: totalChars,
    started_from_zero: startedFromZero,
    max_offset_read: maxOffsetRead,
    verifier_read_complete: verifierReadComplete,
    updated_at: new Date().toISOString(),
  };
  atomicWriteFileSync(verifierSpecReadPath(scratchDir, stage), JSON.stringify(record, null, 2) + '\n');
  return record;
}

function resolveHarnessMetadata(config) {
  const mode = config.verificationMode || (config.track ? 'official' : 'internal');
  const track = config.track || null;
  if (mode !== 'official' && !track) {
    return {
      ok: true,
      verificationMode: 'internal',
      challengeTrack: null,
      harnessIdentity: 'internal-offline-gate',
      harnessVersion: '2',
    };
  }

  if (!track) {
    return {
      ok: false,
      code: 'HARNESS_INCOMPATIBLE',
      error: 'Official verification mode requires --track / DF_TRACK to be set.',
    };
  }
  if (!config.harnessRoot) {
    return {
      ok: false,
      code: 'HARNESS_INCOMPATIBLE',
      error: `Official verification for track '${track}' requires --harness-root / DF_HARNESS_ROOT.`,
    };
  }
  const absHarness = path.resolve(config.harnessRoot);
  if (!fs.existsSync(path.join(absHarness, 'harness'))) {
    return {
      ok: false,
      code: 'HARNESS_INCOMPATIBLE',
      error: `Official harness package missing at ${absHarness}/harness.`,
    };
  }
  const challengeDir = path.join(absHarness, 'challenges', track);
  if (!fs.existsSync(challengeDir)) {
    return {
      ok: false,
      code: 'HARNESS_INCOMPATIBLE',
      error: `Challenge track '${track}' does not exist under ${absHarness}/challenges/.`,
    };
  }

  const pyBin = config.harnessPython || 'python3';
  try {
    execFileSync(pyBin, ['-m', 'harness', '--help'], {
      cwd: absHarness,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    });
  } catch (err) {
    return {
      ok: false,
      code: 'HARNESS_INCOMPATIBLE',
      error: `Official harness python '${pyBin}' failed to load harness module in ${absHarness}: ${String(err.stderr || err.message).trim()}`,
    };
  }

  const gitHead = git(absHarness, ['rev-parse', 'HEAD'], { allowFail: true });
  let harnessVersion = gitHead ? gitHead.slice(0, 12) : null;
  if (!harnessVersion) {
    const pyFiles = listPythonFilesRelative(path.join(absHarness, 'harness'));
    harnessVersion = computeFilesSha256(path.join(absHarness, 'harness'), pyFiles).slice(0, 12);
  }
  return {
    ok: true,
    verificationMode: 'official',
    challengeTrack: track,
    harnessIdentity: path.basename(absHarness),
    harnessVersion,
  };
}

function collectCumulativeSuites(dirs, stage, stateMap = new Map()) {
  const missing = [];
  const digests = {};
  const suiteDirs = {};

  for (let k = 1; k <= stage; k += 1) {
    const kState = stateMap.get(k) || readRawStageState(dirs.scratchDir, k);
    const snapshotDir = kState?.test_snapshot_dir && fs.existsSync(kState.test_snapshot_dir)
      ? kState.test_snapshot_dir
      : null;
    const checksDir = path.join(dirs.checksDir, `stage-${k}`);
    const chosenDir = snapshotDir || (fs.existsSync(checksDir) ? checksDir : null);

    if (!chosenDir) {
      missing.push(k);
      continue;
    }
    const registeredFiles = listRegisteredCheckFiles(chosenDir);
    const pyFiles = listPythonFilesRelative(chosenDir);
    const testFiles = filterTestPyFiles(pyFiles);
    if (testFiles.length === 0) {
      missing.push(k);
      continue;
    }
    const diskSha = computeFilesSha256(chosenDir, registeredFiles);
    if (kState?.spec_tests_sha256 && kState.spec_tests_sha256 !== diskSha) {
      return {
        ok: false,
        code: 'TEST_SNAPSHOT_MISMATCH',
        error: `Stage ${k} tests on disk (${diskSha.slice(0, 12)}) do not match registered digest (${kState.spec_tests_sha256.slice(0, 12)}).`,
      };
    }
    digests[String(k)] = diskSha;
    suiteDirs[String(k)] = chosenDir;
  }

  if (missing.length > 0) {
    return {
      ok: false,
      code: missing.includes(stage) ? 'PRECONDITION_FAILED' : 'MISSING_CUMULATIVE_TESTS',
      missing,
      error: `Missing registered cumulative test suite(s) for stage(s): ${missing.join(', ')}.`,
    };
  }

  return {
    ok: true,
    digests: normalizeCumulativeDigests(digests),
    suiteDirs,
  };
}

function checkPreviousStageSealed(dirs, stage) {
  if (stage <= 1) return { ok: true };
  const prevStage = stage - 1;
  const prevState = readRawStageState(dirs.scratchDir, prevStage);
  if (prevState && prevState.schema_version >= 2 && prevState.current_state !== STAGE_STATES.SEALED) {
    return {
      ok: false,
      code: 'PRECONDITION_FAILED',
      error: `Stage ${prevStage} is in state ${prevState.current_state} (must be SEALED before starting Stage ${stage}).`,
    };
  }
  const prevTag = `stage-${prevStage}-green`;
  const tagRef = git(dirs.resultDir, ['rev-parse', '--verify', `refs/tags/${prevTag}`], { allowFail: true });
  const prevDir = path.join(dirs.resultDir, `stage-${prevStage}`);
  if (!tagRef || !fs.existsSync(prevDir)) {
    return {
      ok: false,
      code: 'PRECONDITION_FAILED',
      error: `Stage ${prevStage} is not sealed on main (missing stage-${prevStage}/ or git tag ${prevTag}).`,
    };
  }
  return { ok: true };
}

function syncSpecCopies(dirs, stage, specContentExact, auditorSpecPath, worktreeSpecPath) {
  const canonicalPath = persistedSpecPath(dirs.scratchDir, stage);
  const expectedSha = sha256Hex(specContentExact);
  const existingCanonicalSha = fs.existsSync(canonicalPath) && fs.statSync(canonicalPath).isFile()
    ? sha256Hex(fs.readFileSync(canonicalPath, 'utf8'))
    : null;
  if (existingCanonicalSha !== expectedSha) {
    atomicWriteFileSync(canonicalPath, specContentExact);
  }
  atomicWriteFileSync(auditorSpecPath, specContentExact);
  atomicWriteFileSync(worktreeSpecPath, specContentExact);
  return canonicalPath;
}

function isSpecLockedMode(config, dirs) {
  if (!config || config.allowInlineSpec) return false;
  const autoManifest = dirs ? specManifestPath(dirs.scratchDir) : null;
  const hasAutoManifest = Boolean(autoManifest && fs.existsSync(autoManifest) && fs.statSync(autoManifest).isFile());
  return Boolean(
    config.specManifest
    || hasAutoManifest
    || config.verificationMode === 'official'
    || config.track
    || config.specDir,
  );
}

function checkLockedSpecForStage({
  config,
  dirs,
  stage,
  specText = null,
  expectedSha256 = null,
  requireExpectedSha256 = false,
}) {
  const isOfficialMode = config.verificationMode === 'official' || Boolean(config.track);
  const explicitManifest = config.specManifest ? path.resolve(config.specManifest) : null;
  const autoManifest = specManifestPath(dirs.scratchDir);
  const hasAutoManifest = fs.existsSync(autoManifest) && fs.statSync(autoManifest).isFile();

  if (config.allowInlineSpec && (explicitManifest || isOfficialMode)) {
    return {
      ok: false,
      code: 'SPEC_CONFLICT',
      stage,
      error: 'SPEC_CONFLICT: --allow-inline-spec cannot be combined with official track mode or --spec-manifest.',
    };
  }

  const manifestFile = explicitManifest || (!config.allowInlineSpec && hasAutoManifest ? autoManifest : null);
  if (manifestFile) {
    const loaded = loadSpecManifest(manifestFile);
    if (!loaded.ok) {
      const code = isOfficialMode && loaded.code === 'SPEC_SOURCE_MISSING'
        ? 'OFFICIAL_SPEC_MISSING'
        : loaded.code;
      return { ok: false, code, stage, error: loaded.error };
    }
    return validateStageAgainstManifest({
      manifest: loaded.manifest,
      scratchDir: dirs.scratchDir,
      specDir: config.specDir || loaded.manifest.spec_dir || null,
      stage,
      expectedSha256,
      requireExpectedSha256,
      specText,
      requireOfficial: isOfficialMode,
    });
  }

  if (!config.allowInlineSpec && (isOfficialMode || config.specDir)) {
    const cfgSpecPath = config.specDir
      ? path.join(path.resolve(config.specDir), `stage-${stage}.md`)
      : null;
    const hasDiskSpec = Boolean(cfgSpecPath && fs.existsSync(cfgSpecPath) && fs.statSync(cfgSpecPath).isFile());
    const persistedFile = persistedSpecPath(dirs.scratchDir, stage);
    const hasPersistedSpec = Boolean(fs.existsSync(persistedFile) && fs.statSync(persistedFile).isFile());
    const diskSpecText = hasDiskSpec ? fs.readFileSync(cfgSpecPath, 'utf8') : null;
    const persistedSpecText = hasPersistedSpec ? fs.readFileSync(persistedFile, 'utf8') : null;

    if (diskSpecText === null && persistedSpecText === null) {
      const missingCode = isOfficialMode ? 'OFFICIAL_SPEC_MISSING' : 'SPEC_SOURCE_MISSING';
      return {
        ok: false,
        code: missingCode,
        stage,
        track: config.track || null,
        error: isOfficialMode
          ? `OFFICIAL_SPEC_MISSING: Official track '${config.track || 'official'}' Stage ${stage} specification is missing on disk (neither ${cfgSpecPath || '--spec-dir'} nor ${persistedFile} exists). Refusing to accept arbitrary inline spec_text in official mode.`
          : `SPEC_SOURCE_MISSING: Locked Stage ${stage} specification is missing on disk (neither ${cfgSpecPath || '--spec-dir'} nor ${persistedFile} exists). Pass --allow-inline-spec for ad-hoc inline runs.`,
      };
    }

    const diskSha = diskSpecText !== null ? sha256Hex(diskSpecText) : null;
    const persistedSha = persistedSpecText !== null ? sha256Hex(persistedSpecText) : null;
    const canonicalSha = diskSha || persistedSha;

    if (diskSha && persistedSha && diskSha !== persistedSha) {
      return {
        ok: false,
        code: 'SPEC_CONFLICT',
        stage,
        existing_spec_sha256: diskSha,
        provided_spec_sha256: persistedSha,
        error: `SPEC_CONFLICT: Stage ${stage} source spec (${diskSha}) conflicts with persisted copy (${persistedSha}).`,
      };
    }

    const canonicalText = diskSpecText !== null ? diskSpecText : persistedSpecText;
    if (typeof specText === 'string' && specText.trim().length > 0) {
      const providedSha = sha256Hex(specText);
      const matchesCanonical = canonicalText !== null && specTextMatchesCanonical(specText, canonicalText);
      if (!matchesCanonical && providedSha !== canonicalSha) {
        return {
          ok: false,
          code: 'SPEC_CONFLICT',
          stage,
          existing_spec_sha256: canonicalSha,
          provided_spec_sha256: providedSha,
          error: `SPEC_CONFLICT: Stage ${stage} locked specification on disk (${canonicalSha}) differs from provided inline spec_text (${providedSha}). Pass identical spec text or omit spec_text.`,
        };
      }
    }

    const hasExpectedSha = typeof expectedSha256 === 'string' && expectedSha256.length > 0;
    if (requireExpectedSha256 && !hasExpectedSha) {
      return {
        ok: false,
        code: 'SPEC_CONFLICT',
        stage,
        existing_spec_sha256: canonicalSha,
        actual_spec_sha256: null,
        error: `SPEC_CONFLICT: Stage ${stage} state is missing spec_sha256 for locked specification (${canonicalSha}).`,
      };
    }
    if (hasExpectedSha && expectedSha256 !== canonicalSha) {
      return {
        ok: false,
        code: 'SPEC_CONFLICT',
        stage,
        existing_spec_sha256: canonicalSha,
        actual_spec_sha256: expectedSha256,
        error: `SPEC_CONFLICT: Stage ${stage} state spec_sha256 (${expectedSha256}) differs from locked specification (${canonicalSha}).`,
      };
    }

    return {
      ok: true,
      stage,
      specSha256: canonicalSha,
      canonicalText: diskSpecText !== null ? diskSpecText : persistedSpecText,
    };
  }

  return { ok: true, unlocked: true };
}

function readStageMetadataFallback(scratchDir, stage) {
  const wsMetaPath = path.join(scratchDir, `stage-${stage}-workspace.json`);
  if (!fs.existsSync(wsMetaPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(wsMetaPath, 'utf8'));
  } catch {
    return {};
  }
}

function loadNormalizedState(dirs, stage, harnessMeta) {
  const raw = readRawStageState(dirs.scratchDir, stage);
  if (!raw) return null;
  if (raw.schema_version >= 2) return raw;

  // Migrate legacy v1 state seamlessly without discarding existing history.
  const wsMeta = readStageMetadataFallback(dirs.scratchDir, stage);
  const branchHead = git(dirs.resultDir, ['rev-parse', '--verify', `builder/stage-${stage}`], { allowFail: true });
  const candidateCommit = branchHead && branchHead !== wsMeta.baseCommitSha ? branchHead : null;
  const specFile = persistedSpecPath(dirs.scratchDir, stage);
  const specSha = fs.existsSync(specFile) ? sha256Hex(fs.readFileSync(specFile, 'utf8')) : null;
  const testsSha = raw.spec_tests_sha256 || null;
  const cumul = {};
  for (let k = 1; k <= stage; k += 1) {
    const d = path.join(dirs.checksDir, `stage-${k}`);
    if (fs.existsSync(d)) {
      const files = listPythonFilesRelative(d);
      if (files.length > 0) cumul[String(k)] = computeFilesSha256(d, files);
    }
  }
  const hasSealed = Boolean(raw.sealed?.tag);
  let stateEnum = STAGE_STATES.PREPARED;
  if (hasSealed) stateEnum = STAGE_STATES.SEALED;
  else if (candidateCommit && testsSha) stateEnum = STAGE_STATES.READY;
  else if (candidateCommit || testsSha) stateEnum = STAGE_STATES.COLLECTING;

  return {
    ...createInitialStageState({
      runId: path.basename(dirs.runRoot),
      stage,
      generation: 1,
      specSha256: specSha,
      baseCommitSha: wsMeta.baseCommitSha || null,
      timestamp: raw.registered_at || new Date().toISOString(),
    }),
    current_state: stateEnum,
    candidate_commit_sha: candidateCommit,
    clauses_count: raw.clauses_count || 0,
    test_files: raw.test_files || [],
    spec_tests_sha256: testsSha,
    cumulative_test_digests: cumul,
    verifications: raw.verifications || {},
    // Legacy v1 internal passes must NOT synthesize a v2 proof binding for the current verification mode/track.
    valid_proof: null,
    sealed: raw.sealed || null,
  };
}

function isOfficialProofSatisfied(state, harnessMeta) {
  if (!harnessMeta || harnessMeta.verificationMode !== 'official') {
    return true;
  }
  const proof = state?.valid_proof;
  return Boolean(
    proof
    && proof.verification_mode === 'official'
    && proof.challenge_track === harnessMeta.challengeTrack
    && proof.official_harness?.ok === true,
  );
}

function buildCurrentBindingForState(dirs, state, harnessMeta) {
  const stage = state.stage;
  const wsMeta = readStageMetadataFallback(dirs.scratchDir, stage);
  const candidateCommitSha = state.candidate_commit_sha || null;
  const baseCommitSha = state.base_commit_sha || wsMeta.baseCommitSha || null;
  const cumul = normalizeCumulativeDigests(state.cumulative_test_digests || {});
  const binding = computeInputBinding({
    runId: state.run_id || path.basename(dirs.runRoot),
    stage,
    generation: state.generation || 1,
    specSha256: state.spec_sha256 || null,
    candidateCommitSha,
    baseCommitSha,
    cumulativeTestDigests: cumul,
    verificationMode: harnessMeta.verificationMode,
    challengeTrack: harnessMeta.challengeTrack,
    harnessIdentity: harnessMeta.harnessIdentity,
    harnessVersion: harnessMeta.harnessVersion,
  });
  return { binding, digest: bindingDigest(binding) };
}

async function handlePrepare(args, config) {
  assertAllowedKeys(args, ['stage', 'spec_text'], 'dfmcp_prepare');
  assertStage(args.stage, 'dfmcp_prepare');
  if (args.spec_text !== undefined) {
    assertNonEmptyString(args.spec_text, 'spec_text', 'dfmcp_prepare');
  }

  const runRoot = requireRunRoot(config, 'dfmcp_prepare');
  const dirs = initRunDirectories({ runRoot });
  const prevCheck = checkPreviousStageSealed(dirs, args.stage);
  if (!prevCheck.ok) {
    return toolJsonResult({
      ok: false,
      code: prevCheck.code,
      stage: args.stage,
      error: prevCheck.error,
    });
  }

  const hasInlineSpec = typeof args.spec_text === 'string' && args.spec_text.trim().length > 0;
  const specLock = checkLockedSpecForStage({
    config,
    dirs,
    stage: args.stage,
    specText: hasInlineSpec ? args.spec_text : null,
  });
  if (!specLock.ok) {
    return toolJsonResult({
      ok: false,
      code: specLock.code,
      stage: args.stage,
      ...(config.track ? { track: config.track } : {}),
      ...(specLock.expected_spec_sha256 ? { existing_spec_sha256: specLock.expected_spec_sha256 } : {}),
      ...(specLock.existing_spec_sha256 ? { existing_spec_sha256: specLock.existing_spec_sha256 } : {}),
      ...(specLock.provided_spec_sha256 ? { provided_spec_sha256: specLock.provided_spec_sha256 } : {}),
      ...(specLock.code === 'SPEC_CONFLICT' ? {
        next_action: `ACTION_REQUIRED: A locked specification already exists on disk for Stage ${args.stage}. Do NOT pass inline spec_text — call dfmcp_prepare({ stage: ${args.stage} }) WITHOUT spec_text, then read the exact specification with dfmcp_read_spec({ stage: ${args.stage} }).`,
      } : {}),
      error: specLock.error,
    });
  }

  const cfgSpecPath = config.specDir
    ? path.join(path.resolve(config.specDir), `stage-${args.stage}.md`)
    : null;
  const hasDiskSpec = Boolean(cfgSpecPath && fs.existsSync(cfgSpecPath) && fs.statSync(cfgSpecPath).isFile());
  const persistedFile = persistedSpecPath(dirs.scratchDir, args.stage);
  const hasPersistedSpec = Boolean(fs.existsSync(persistedFile) && fs.statSync(persistedFile).isFile());

  const diskSpecText = hasDiskSpec ? fs.readFileSync(cfgSpecPath, 'utf8') : null;
  const persistedSpecText = hasPersistedSpec ? fs.readFileSync(persistedFile, 'utf8') : null;

  if (!hasInlineSpec && !hasDiskSpec && !hasPersistedSpec && typeof specLock.canonicalText !== 'string') {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      error: `ACTION_REQUIRED: No specification file exists on disk for Stage ${args.stage}. Call dfmcp_prepare({ stage: ${args.stage}, spec_text: "<verbatim Stage ${args.stage} specification>" }) so stage-${args.stage}-spec.md is written on disk for Builder and Spec-Auditor.`,
    });
  }

  const rawSpecExact = !specLock.unlocked && typeof specLock.canonicalText === 'string'
    ? specLock.canonicalText
    : hasInlineSpec
      ? args.spec_text
      : typeof specLock.canonicalText === 'string'
        ? specLock.canonicalText
        : hasDiskSpec
          ? diskSpecText
          : persistedSpecText;
  const specSource = !specLock.unlocked && specLock.canonicalText !== undefined
    ? (config.specManifest ? 'spec-manifest' : 'spec-dir')
    : hasInlineSpec
      ? 'inline'
      : hasDiskSpec
        ? 'spec-dir'
        : 'persisted';
  const specSha256 = sha256Hex(rawSpecExact);
  const specBytes = Buffer.byteLength(rawSpecExact, 'utf8');
  const runId = path.basename(dirs.runRoot);

  const lockResult = withStageStateLock(dirs.scratchDir, args.stage, () => {
    const existing = readRawStageState(dirs.scratchDir, args.stage);
    if (existing) {
      if (existing.spec_sha256 && existing.spec_sha256 !== specSha256) {
        appendEvent(dirs.scratchDir, {
          run_id: existing.run_id || runId,
          stage: args.stage,
          generation: existing.generation || 1,
          revision: existing.revision || 1,
          acting_role: config.seatRole || 'coordinator',
          event_type: 'SPEC_CONFLICT',
          previous_state: existing.current_state || null,
          new_state: existing.current_state || null,
          result_code: 'SPEC_CONFLICT',
          artifact_ids: {
            existing_spec_sha256: existing.spec_sha256,
            provided_spec_sha256: specSha256,
          },
          details: { spec_source: specSource },
        });
        return {
          conflict: true,
          existingSpecSha256: existing.spec_sha256,
        };
      }

      if (existing.current_state === STAGE_STATES.SEALED || existing.sealed?.tag) {
        return {
          conflict: false,
          resumed: true,
          alreadySealed: true,
          state: existing,
          prepared: {
            stage: args.stage,
            builderWorktreeDir: null,
            stageDir: path.join(dirs.resultDir, `stage-${args.stage}`),
            auditorDir: path.join(dirs.auditorRootDir, `stage-${args.stage}`),
            baseCommitSha: existing.base_commit_sha || null,
          },
          worktreeSpecPath: null,
        };
      }

      const prepared = prepareStageWorkspace({
        resultDir: dirs.resultDir,
        scratchDir: dirs.scratchDir,
        stage: args.stage,
        scaffoldDir: config.scaffoldDir || undefined,
        resumeIfExists: true,
        forceReset: false,
      });

      const auditorSpecPath = path.join(prepared.auditorDir, 'spec', `stage-${args.stage}.md`);
      const worktreeSpecPath = path.join(dirs.worktreesDir, `stage-${args.stage}-spec.md`);
      syncSpecCopies(dirs, args.stage, rawSpecExact, auditorSpecPath, worktreeSpecPath);

      appendEvent(dirs.scratchDir, {
        run_id: existing.run_id || runId,
        stage: args.stage,
        generation: existing.generation || 1,
        revision: existing.revision || 1,
        acting_role: config.seatRole || 'coordinator',
        event_type: 'STAGE_RESUMED',
        previous_state: existing.current_state || null,
        new_state: existing.current_state || null,
        artifact_ids: {
          spec_sha256: specSha256,
          base_commit_sha: prepared.baseCommitSha,
          candidate_commit_sha: existing.candidate_commit_sha || null,
          spec_tests_sha256: existing.spec_tests_sha256 || null,
        },
        details: { spec_source: specSource, resumed: true },
      });

      return {
        conflict: false,
        resumed: true,
        state: existing,
        prepared,
        worktreeSpecPath,
      };
    }

    const prepared = prepareStageWorkspace({
      resultDir: dirs.resultDir,
      scratchDir: dirs.scratchDir,
      stage: args.stage,
      scaffoldDir: config.scaffoldDir || undefined,
      resumeIfExists: false,
      forceReset: false,
    });

    const auditorSpecPath = path.join(prepared.auditorDir, 'spec', `stage-${args.stage}.md`);
    const worktreeSpecPath = path.join(dirs.worktreesDir, `stage-${args.stage}-spec.md`);
    syncSpecCopies(dirs, args.stage, rawSpecExact, auditorSpecPath, worktreeSpecPath);

    const nowIso = new Date().toISOString();
    const initialState = createInitialStageState({
      runId,
      stage: args.stage,
      generation: 1,
      specSha256,
      specSource,
      specBytes,
      baseCommitSha: prepared.baseCommitSha,
      candidateBranch: `builder/stage-${args.stage}`,
      timestamp: nowIso,
    });
    writeStageState(dirs.scratchDir, args.stage, initialState);

    appendEvent(dirs.scratchDir, {
      run_id: runId,
      stage: args.stage,
      generation: initialState.generation,
      revision: initialState.revision,
      acting_role: config.seatRole || 'coordinator',
      event_type: 'STAGE_PREPARED',
      previous_state: null,
      new_state: initialState.current_state,
      timestamp: nowIso,
      artifact_ids: {
        spec_sha256: specSha256,
        base_commit_sha: prepared.baseCommitSha,
        candidate_branch: `builder/stage-${args.stage}`,
      },
      details: { spec_source: specSource, spec_bytes: specBytes },
    });

    return {
      conflict: false,
      resumed: false,
      state: initialState,
      prepared,
      worktreeSpecPath,
    };
  });

  if (lockResult.conflict) {
    return toolJsonResult({
      ok: false,
      code: 'SPEC_CONFLICT',
      stage: args.stage,
      existing_spec_sha256: lockResult.existingSpecSha256,
      provided_spec_sha256: specSha256,
      error: `SPEC_CONFLICT: Stage ${args.stage} was already prepared with spec_sha256=${lockResult.existingSpecSha256}, which differs from provided spec_sha256=${specSha256}. Refusing to overwrite existing workspace.`,
    });
  }

  const trimmedSpecText = rawSpecExact.trim();
  const specChars = Array.from(rawSpecExact).length;
  const recommendedChunkLimit = 3500;
  const totalChunks = Math.max(1, Math.ceil(specChars / recommendedChunkLimit));
  const isTruncatedSpecText = specBytes > 2000;
  const returnedSpecText = isTruncatedSpecText
    ? `${trimmedSpecText.slice(0, 500).trim()}\n... [truncated in dfmcp_prepare; read full spec via dfmcp_read_spec({ stage: ${args.stage}, offset, limit: ${recommendedChunkLimit} })]`
    : trimmedSpecText;

  return toolJsonResult({
    ok: true,
    stage: lockResult.prepared.stage,
    resumed: lockResult.resumed,
    ...(lockResult.alreadySealed ? { already_sealed: true, sealed: lockResult.state.sealed || null } : {}),
    current_state: lockResult.state.current_state,
    spec_sha256: specSha256,
    spec_bytes: specBytes,
    spec_chars: specChars,
    recommended_chunk_limit: recommendedChunkLimit,
    total_chunks: totalChunks,
    ...(isTruncatedSpecText ? { spec_text_truncated: true } : {}),
    builderWorktreeDir: lockResult.prepared.builderWorktreeDir,
    stageDir: lockResult.prepared.stageDir,
    auditorDir: lockResult.prepared.auditorDir,
    builderSpecPath: lockResult.worktreeSpecPath,
    specText: returnedSpecText,
    specSource,
    baseCommitSha: lockResult.prepared.baseCommitSha,
    auditor_gate_contract: AUDITOR_GATE_CONTRACT,
    ...(!lockResult.alreadySealed ? {
      next_action: totalChunks === 1
        ? `Stage ${args.stage} is ready (${specChars} chars, 1 chunk). Read the exact full spec via dfmcp_read_spec({ stage: ${args.stage}, offset: 0, limit: ${recommendedChunkLimit} }), then send the complete verbatim Stage ${args.stage} specification to Builder and Spec-Auditor ONLY (1 jam_send each). Include stage=${args.stage}, spec_sha256="${specSha256}", stageDir="${lockResult.prepared.stageDir}", builderSpecPath="${lockResult.worktreeSpecPath}" (to Builder), and auditorDir="${lockResult.prepared.auditorDir}" (to Spec-Auditor). NEVER write Verifier's @handle inside Builder or Spec-Auditor messages, and instruct both to report initial Stage ${args.stage} outputs back to you (Coordinator).`
        : `Stage ${args.stage} is ready (${specChars} chars across ${totalChunks} chunks of <= ${recommendedChunkLimit} chars). Paginate dfmcp_read_spec({ stage: ${args.stage}, offset, limit: ${recommendedChunkLimit} }) ONE chunk at a time until has_more=false, and transmit the COMPLETE verbatim Stage ${args.stage} specification to Builder and Spec-Auditor as numbered "[Stage ${args.stage} Spec — Part k/${totalChunks}]" jam_send messages (<= 4,000 chars per message, at most 2 jam_send calls per tool-call step inside this SAME turn: one part to Builder and that same part to Spec-Auditor — NEVER end your turn or reply "Done." until Part ${totalChunks}/${totalChunks} is sent). Put metadata (stage=${args.stage}, spec_sha256="${specSha256}", stageDir="${lockResult.prepared.stageDir}", builderSpecPath="${lockResult.worktreeSpecPath}" / auditorDir="${lockResult.prepared.auditorDir}") in Part 1/${totalChunks} ONLY, and NEVER write Verifier's @handle inside any Builder or Spec-Auditor kickoff message. Instruct both seats to report initial Stage ${args.stage} outputs back to you (Coordinator).`,
    } : {}),
  });
}

async function handleWriteFile(args, config) {
  assertAllowedKeys(args, ['stage', 'path', 'content'], 'dfmcp_write_file');
  assertStage(args.stage, 'dfmcp_write_file');
  assertNonEmptyString(args.path, 'path', 'dfmcp_write_file');
  assertNonEmptyString(args.content, 'content', 'dfmcp_write_file');

  const runRoot = requireRunRoot(config, 'dfmcp_write_file');
  const dirs = initRunDirectories({ runRoot });
  const role = normalizeRole(config?.seatRole);

  return withStageStateLock(dirs.scratchDir, args.stage, () => {
    const curState = readRawStageState(dirs.scratchDir, args.stage);
    if (curState?.current_state === STAGE_STATES.SEALED || curState?.sealed?.tag) {
      return toolJsonResult({
        ok: false,
        code: 'STAGE_SEALED',
        stage: args.stage,
        error: `Stage ${args.stage} is already SEALED and immutable.`,
      });
    }
    if (curState?.current_state === STAGE_STATES.SEALING) {
      return toolJsonResult({
        ok: false,
        code: 'SEALING_IN_PROGRESS',
        stage: args.stage,
        error: `SEALING_IN_PROGRESS: Stage ${args.stage} is currently being sealed; writes are temporarily locked.`,
      });
    }
    if (role === 'optimizer') {
      const optStatus = curState?.optimization?.status || null;
      if (!['PENDING', 'CANDIDATE_COMMITTED', 'NEEDS_FIX'].includes(optStatus)) {
        return toolJsonResult({
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage: args.stage,
          error: `Stage ${args.stage} is not open for optimization (optimization status=${optStatus || 'NONE'}). Wait for Verifier to pass the initial baseline commit first.`,
        });
      }
    }

    let baseDir;
    if (role === 'spec-auditor') {
      const auditorDir = path.join(dirs.auditorRootDir, `stage-${args.stage}`);
      if (!fs.existsSync(auditorDir) && !curState) {
        return toolJsonResult({
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage: args.stage,
          error: `Stage ${args.stage} auditor workspace does not exist yet. Wait for Coordinator to call dfmcp_prepare(${args.stage}).`,
        });
      }
      baseDir = path.join(auditorDir, 'checks');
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
        error: `dfmcp_write_file: do not create "${normalizedRel}" inside stage-${args.stage}/; read the real spec via dfmcp_read_spec(${args.stage}) or cat.`,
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
  });
}

async function handleCommit(args, config) {
  assertAllowedKeys(args, ['stage', 'summary'], 'dfmcp_commit');
  assertStage(args.stage, 'dfmcp_commit');
  assertNonEmptyString(args.summary, 'summary', 'dfmcp_commit');

  const runRoot = requireRunRoot(config, 'dfmcp_commit');
  const dirs = initRunDirectories({ runRoot });
  const runId = path.basename(dirs.runRoot);

  return withStageStateLock(dirs.scratchDir, args.stage, () => {
    const prevState = readRawStageState(dirs.scratchDir, args.stage);
    if (prevState?.current_state === STAGE_STATES.SEALED || prevState?.sealed?.tag) {
      return toolJsonResult({
        ok: false,
        code: 'STAGE_SEALED',
        stage: args.stage,
        error: `Stage ${args.stage} is SEALED and immutable.`,
      });
    }
    if (prevState?.current_state === STAGE_STATES.SEALING) {
      return toolJsonResult({
        ok: false,
        code: 'SEALING_IN_PROGRESS',
        stage: args.stage,
        error: `SEALING_IN_PROGRESS: Stage ${args.stage} is currently being sealed; commits are locked.`,
      });
    }

    const role = normalizeRole(config?.seatRole);
    if (role === 'optimizer') {
      const optStatus = prevState?.optimization?.status || null;
      if (!['PENDING', 'CANDIDATE_COMMITTED', 'NEEDS_FIX'].includes(optStatus)) {
        return toolJsonResult({
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage: args.stage,
          error: `Stage ${args.stage} is not open for optimization commits (optimization status=${optStatus || 'NONE'}). Wait for Verifier to verify the initial baseline commit first.`,
        });
      }
    }

    const wsMeta = readStageMetadataFallback(dirs.scratchDir, args.stage);
    if (!wsMeta.builderWorktreeDir) {
      return toolJsonResult({
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage: args.stage,
        error: `Stage ${args.stage} is not prepared yet. Call dfmcp_prepare(${args.stage}) first.`,
      });
    }

    let committed;
    let idempotent = false;
    try {
      committed = commitStageCandidate({
        resultDir: dirs.resultDir,
        scratchDir: dirs.scratchDir,
        stage: args.stage,
        message: args.summary,
        authorName: role === 'optimizer' ? 'dark-factory-optimizer' : 'dark-factory-builder',
        authorEmail: role === 'optimizer' ? 'optimizer@dark-factory.local' : 'builder@dark-factory.local',
      });
    } catch (err) {
      const msg = err?.message || String(err);
      if (msg.startsWith('NO_CHANGES:') && prevState?.candidate_commit_sha) {
        const branchHead = git(dirs.resultDir, ['rev-parse', '--verify', `builder/stage-${args.stage}`], { allowFail: true });
        if (branchHead && branchHead === prevState.candidate_commit_sha) {
          idempotent = true;
          committed = {
            commitSha: branchHead,
            branch: `builder/stage-${args.stage}`,
            changedFiles: [],
          };
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    let currentStateName = prevState?.current_state || null;
    let resolvedState = prevState || null;
    if (!idempotent) {
      const stateToUpdate = prevState?.schema_version >= 2
        ? prevState
        : createInitialStageState({
          runId,
          stage: args.stage,
          generation: 1,
          baseCommitSha: wsMeta.baseCommitSha || null,
          candidateBranch: committed.branch,
        });

      const ts = new Date().toISOString();
      const { state: nextState, invalidatedProof } = transition(stateToUpdate, {
        type: 'CANDIDATE_COMMITTED',
        commit_sha: committed.commitSha,
        base_commit_sha: wsMeta.baseCommitSha || stateToUpdate.base_commit_sha,
        timestamp: ts,
      });
      if (role === 'optimizer' && nextState.optimization) {
        nextState.optimization = {
          ...nextState.optimization,
          status: 'CANDIDATE_COMMITTED',
          candidate_commit_sha: committed.commitSha,
          summary: args.summary,
          updated_at: ts,
        };
      } else if (role === 'builder' && nextState.optimization) {
        nextState.optimization = null;
      }
      writeStageState(dirs.scratchDir, args.stage, nextState);
      currentStateName = nextState.current_state;
      resolvedState = nextState;

      appendEvent(dirs.scratchDir, {
        run_id: nextState.run_id || runId,
        stage: args.stage,
        generation: nextState.generation,
        revision: nextState.revision,
        acting_role: config.seatRole || 'builder',
        event_type: 'CANDIDATE_COMMITTED',
        previous_state: stateToUpdate.current_state,
        new_state: nextState.current_state,
        timestamp: ts,
        artifact_ids: {
          commit_sha: committed.commitSha,
          base_commit_sha: nextState.base_commit_sha,
        },
        details: {
          changed_files_count: committed.changedFiles.length,
          invalidated_proof: invalidatedProof,
          ...(role === 'optimizer' ? { optimization_candidate: true } : {}),
        },
      });
      if (invalidatedProof) {
        appendEvent(dirs.scratchDir, {
          run_id: nextState.run_id || runId,
          stage: args.stage,
          generation: nextState.generation,
          revision: nextState.revision,
          acting_role: 'system',
          event_type: 'PROOF_INVALIDATED',
          previous_state: stateToUpdate.current_state,
          new_state: nextState.current_state,
          timestamp: ts,
          artifact_ids: { commit_sha: committed.commitSha },
          details: { reason: role === 'optimizer' ? 'OPTIMIZATION_CANDIDATE_COMMIT' : 'NEW_CANDIDATE_COMMIT' },
        });
      }
    }

    const hasPriorVerification = Array.isArray(resolvedState?.verification_history)
      && resolvedState.verification_history.length > 0;
    const hygieneWarnings = Array.isArray(committed.warnings) ? committed.warnings : [];
    const baseNextAction = role === 'optimizer'
      ? `Send optimized Stage ${args.stage} commit_sha=${committed.commitSha} (with paired baseline vs candidate measurements and unseen-input validation) directly to the Verifier seat's exact @handle via jam_send so Verifier re-runs dfmcp_verify for Stage ${args.stage}, then reply 'Done.'.`
      : hasPriorVerification
        ? `Send fix commit_sha=${committed.commitSha} directly to the Verifier seat's exact @handle via jam_send so Verifier re-runs dfmcp_verify for Stage ${args.stage}.`
        : `Send initial Stage ${args.stage} commit_sha=${committed.commitSha} and your covered clauses checklist to Coordinator's exact @handle via jam_send (do NOT tag the Verifier seat on the initial commit) so Coordinator dispatches the complete Stage ${args.stage} verification handoff.`;
    const nextAction = hygieneWarnings.length > 0
      ? `${baseNextAction} HYGIENE_WARNINGS: ${hygieneWarnings.join(' | ')}`
      : baseNextAction;

    return toolJsonResult({
      ok: true,
      stage: args.stage,
      ...(idempotent ? { idempotent: true } : {}),
      current_state: currentStateName,
      commit_sha: committed.commitSha,
      branch: committed.branch,
      changed_files: committed.changedFiles,
      ...(hygieneWarnings.length > 0 ? { hygiene_warnings: hygieneWarnings } : {}),
      next_action: nextAction,
    });
  });
}

async function handleCompleteOptimization(args, config) {
  assertAllowedKeys(args, ['stage', 'improved', 'summary'], 'dfmcp_complete_optimization');
  assertStage(args.stage, 'dfmcp_complete_optimization');
  if (typeof args.improved !== 'boolean') {
    throw new Error('dfmcp_complete_optimization: improved must be a boolean');
  }
  assertNonEmptyString(args.summary, 'summary', 'dfmcp_complete_optimization');

  if (args.improved) {
    return toolJsonResult({
      ok: false,
      code: 'INVALID_ARGUMENT',
      stage: args.stage,
      error: 'To submit an improved candidate, call dfmcp_commit({ stage, summary }) so Verifier re-verifies your commit. Call dfmcp_complete_optimization with improved=false only to retain or roll back to the verified baseline.',
    });
  }

  const runRoot = requireRunRoot(config, 'dfmcp_complete_optimization');
  const dirs = initRunDirectories({ runRoot });
  const runId = path.basename(dirs.runRoot);

  return withStageStateLock(dirs.scratchDir, args.stage, () => {
    const curState = readRawStageState(dirs.scratchDir, args.stage);
    if (!curState) {
      return toolJsonResult({
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage: args.stage,
        error: `No stage state found for Stage ${args.stage}.`,
      });
    }
    if (curState.current_state === STAGE_STATES.SEALED || curState.sealed?.tag) {
      return toolJsonResult({
        ok: true,
        already_sealed: true,
        stage: args.stage,
        error: `Stage ${args.stage} is already SEALED.`,
      });
    }
    const opt = curState.optimization;
    if (!opt || !opt.baseline_commit_sha || !opt.baseline_valid_proof) {
      return toolJsonResult({
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage: args.stage,
        error: `Stage ${args.stage} does not have a verified baseline commit awaiting optimization.`,
      });
    }

    const baselineSha = opt.baseline_commit_sha;
    const hadCandidate = Boolean(opt.candidate_commit_sha && opt.candidate_commit_sha !== baselineSha);
    restoreStageWorktreeToCommit({
      scratchDir: dirs.scratchDir,
      stage: args.stage,
      commitSha: baselineSha,
    });

    const ts = new Date().toISOString();
    const prevStateName = curState.current_state;
    const finalOptStatus = hadCandidate ? 'ROLLED_BACK' : 'SKIPPED';
    const nextState = structuredClone(curState);
    nextState.candidate_commit_sha = baselineSha;
    nextState.valid_proof = structuredClone(opt.baseline_valid_proof);
    nextState.current_state = STAGE_STATES.VERIFIED;
    nextState.last_error = null;
    nextState.consecutive_failure_count = 0;
    nextState.same_diagnosis_count = 0;
    nextState.last_failure_signature = null;
    nextState.escalation_recommended = false;
    nextState.revision = (nextState.revision || 1) + 1;
    nextState.timestamps = { ...(nextState.timestamps || {}), updated_at: ts };
    nextState.optimization = {
      ...opt,
      status: finalOptStatus,
      summary: args.summary,
      updated_at: ts,
    };
    writeStageState(dirs.scratchDir, args.stage, nextState);

    appendEvent(dirs.scratchDir, {
      run_id: nextState.run_id || runId,
      stage: args.stage,
      generation: nextState.generation,
      revision: nextState.revision,
      acting_role: config.seatRole || 'optimizer',
      event_type: hadCandidate ? 'OPTIMIZATION_ROLLED_BACK' : 'OPTIMIZATION_SKIPPED',
      previous_state: prevStateName,
      new_state: nextState.current_state,
      result_code: RESULT_CODES.PASS,
      timestamp: ts,
      artifact_ids: {
        baseline_commit_sha: baselineSha,
        spec_tests_sha256: nextState.spec_tests_sha256,
      },
      details: {
        optimization_status: finalOptStatus,
        summary: args.summary,
      },
    });

    return toolJsonResult({
      ok: true,
      stage: args.stage,
      optimization_status: finalOptStatus,
      baseline_commit_sha: baselineSha,
      spec_tests_sha256: nextState.spec_tests_sha256,
      current_state: nextState.current_state,
      next_action: `Optimization closed (${finalOptStatus}) for Stage ${args.stage}; verified baseline commit_sha=${baselineSha} is restored and ready to seal. Send ONE concise jam_send to the Verifier seat's exact @handle reporting optimization_status=${finalOptStatus}, baseline_commit_sha="${baselineSha}", spec_tests_sha256="${nextState.spec_tests_sha256}", and your brief summary so Verifier immediately calls dfmcp_seal, then reply 'Done.'.`,
    });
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
  const runId = path.basename(dirs.runRoot);
  const auditorChecksDir = path.join(dirs.auditorRootDir, `stage-${args.stage}`, 'checks');
  const targetChecksDir = path.join(dirs.checksDir, `stage-${args.stage}`);

  const lockOut = withStageStateLock(dirs.scratchDir, args.stage, () => {
    const prevState = readRawStageState(dirs.scratchDir, args.stage);
    if (prevState?.current_state === STAGE_STATES.SEALED || prevState?.sealed?.tag) {
      return { earlyPayload: { ok: false, code: 'STAGE_SEALED', stage: args.stage, error: `Stage ${args.stage} is SEALED and immutable.` } };
    }
    if (prevState?.current_state === STAGE_STATES.SEALING) {
      return {
        earlyPayload: {
          ok: false,
          code: 'SEALING_IN_PROGRESS',
          stage: args.stage,
          error: `SEALING_IN_PROGRESS: Stage ${args.stage} is currently being sealed; test registration is locked.`,
        },
      };
    }

    const specLock = checkLockedSpecForStage({
      config,
      dirs,
      stage: args.stage,
      expectedSha256: prevState?.spec_sha256 || null,
      requireExpectedSha256: true,
    });
    if (!specLock.ok) {
      return {
        earlyPayload: {
          ok: false,
          code: specLock.code,
          stage: args.stage,
          error: specLock.error,
        },
      };
    }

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
      return {
        earlyPayload: {
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage: args.stage,
          error: `ACTION_REQUIRED: No test_*.py files found in ${auditorChecksDir} or ${targetChecksDir}. YOU (Spec-Auditor) must write pytest tests yourself using dfmcp_write_file({ stage: ${args.stage}, path: "test_stage_${args.stage}.py", content: "..." }) with httpx.Client and os.environ["BASE_URL"], then call dfmcp_register_tests again. Do not hand off until registration succeeds.`,
        },
      };
    }

    const testSuiteValidation = validateAuditorTestSuite({
      sourceDir,
      sourcePyFiles,
      sourceTestFiles,
      stage: args.stage,
      sanitizeFn: sanitizeSecrets,
    });
    if (!testSuiteValidation.ok) {
      return { earlyPayload: testSuiteValidation.earlyPayload };
    }

    const supersededCheck = loadAndValidateSupersededTests(sourceDir, args.stage, dirs);
    if (!supersededCheck.ok) {
      return {
        earlyPayload: {
          ok: false,
          code: supersededCheck.code,
          stage: args.stage,
          error: `ACTION_REQUIRED: ${supersededCheck.error} Rewrite or remove ${SUPERSEDED_TESTS_FILE} via dfmcp_write_file, then call dfmcp_register_tests again.`,
        },
      };
    }

    const sourceFilesToSync = listRegisteredCheckFiles(sourceDir);
    if (path.resolve(sourceDir) !== path.resolve(targetChecksDir)) {
      syncPyFiles(sourceDir, targetChecksDir, sourceFilesToSync);
    }

    const registeredAllFiles = listRegisteredCheckFiles(targetChecksDir);
    const registeredPyFiles = listPythonFilesRelative(targetChecksDir);
    const registeredTestFiles = filterTestPyFiles(registeredPyFiles);
    const finalSha = computeFilesSha256(targetChecksDir, registeredAllFiles);
    const snapshotDir = createImmutableTestSnapshot(dirs.checksDir, args.stage, finalSha, targetChecksDir, registeredAllFiles);

    const cumulativeDigests = {};
    for (let k = 1; k < args.stage; k += 1) {
      const kState = readRawStageState(dirs.scratchDir, k);
      if (kState?.spec_tests_sha256) {
        cumulativeDigests[String(k)] = kState.spec_tests_sha256;
      } else {
        const kDir = path.join(dirs.checksDir, `stage-${k}`);
        if (fs.existsSync(kDir)) {
          const kFiles = listRegisteredCheckFiles(kDir);
          if (kFiles.length > 0) cumulativeDigests[String(k)] = computeFilesSha256(kDir, kFiles);
        }
      }
    }
    cumulativeDigests[String(args.stage)] = finalSha;

    const alreadySame = Boolean(
      prevState
      && prevState.schema_version >= 2
      && prevState.spec_tests_sha256 === finalSha
      && prevState.clauses_count === args.clauses_count
      && prevState.test_snapshot_dir === snapshotDir,
    );

    if (alreadySame) {
      return {
        idempotent: true,
        state: prevState,
        registeredTestFiles,
        specTestsSha256: finalSha,
      };
    }

    const wsMeta = readStageMetadataFallback(dirs.scratchDir, args.stage);
    const stateToUpdate = prevState?.schema_version >= 2
      ? prevState
      : createInitialStageState({
        runId,
        stage: args.stage,
        generation: 1,
        baseCommitSha: wsMeta.baseCommitSha || null,
      });

    const ts = new Date().toISOString();
    const { state: nextState, invalidatedProof } = transition(stateToUpdate, {
      type: 'TESTS_REGISTERED',
      spec_tests_sha256: finalSha,
      clauses_count: args.clauses_count,
      test_files: registeredTestFiles,
      test_snapshot_dir: snapshotDir,
      cumulative_test_digests: cumulativeDigests,
      timestamp: ts,
    });
    if (invalidatedProof && nextState.optimization) {
      nextState.optimization = null;
    }
    writeStageState(dirs.scratchDir, args.stage, nextState);

    appendEvent(dirs.scratchDir, {
      run_id: nextState.run_id || runId,
      stage: args.stage,
      generation: nextState.generation,
      revision: nextState.revision,
      acting_role: config.seatRole || 'spec-auditor',
      event_type: 'TESTS_REGISTERED',
      previous_state: stateToUpdate.current_state,
      new_state: nextState.current_state,
      timestamp: ts,
      artifact_ids: {
        spec_tests_sha256: finalSha,
        cumulative_test_digests: nextState.cumulative_test_digests,
      },
      details: {
        clauses_count: args.clauses_count,
        test_files: registeredTestFiles,
        test_snapshot_dir: snapshotDir,
        invalidated_proof: invalidatedProof,
      },
    });
    if (invalidatedProof) {
      appendEvent(dirs.scratchDir, {
        run_id: nextState.run_id || runId,
        stage: args.stage,
        generation: nextState.generation,
        revision: nextState.revision,
        acting_role: 'system',
        event_type: 'PROOF_INVALIDATED',
        previous_state: stateToUpdate.current_state,
        new_state: nextState.current_state,
        timestamp: ts,
        artifact_ids: { spec_tests_sha256: finalSha },
        details: { reason: 'TESTS_UPDATED' },
      });
    }

    return {
      idempotent: false,
      state: nextState,
      registeredTestFiles,
      specTestsSha256: finalSha,
    };
  });

  if (lockOut.earlyPayload) {
    return toolJsonResult(lockOut.earlyPayload);
  }

  let builderCommitSha = lockOut.state?.candidate_commit_sha || null;
  if (!builderCommitSha) {
    const wsMeta = readStageMetadataFallback(dirs.scratchDir, args.stage);
    const branchHead = git(dirs.resultDir, ['rev-parse', '--verify', `builder/stage-${args.stage}`], { allowFail: true });
    if (branchHead && branchHead !== wsMeta.baseCommitSha) {
      builderCommitSha = branchHead;
    }
  }

  const hasPriorVerification = Array.isArray(lockOut.state?.verification_history)
    && lockOut.state.verification_history.length > 0;

  return toolJsonResult({
    ok: true,
    stage: args.stage,
    ...(lockOut.idempotent ? { idempotent: true } : {}),
    current_state: lockOut.state?.current_state,
    clauses_count: args.clauses_count,
    test_files: lockOut.registeredTestFiles,
    spec_tests_sha256: lockOut.specTestsSha256,
    ...(builderCommitSha ? { builder_commit_sha: builderCommitSha } : {}),
    next_action: hasPriorVerification
      ? `Send updated Stage ${args.stage} spec_tests_sha256=${lockOut.specTestsSha256}${builderCommitSha ? ` commit_sha=${builderCommitSha}` : ''} directly to the Verifier seat's exact @handle via jam_send so Verifier re-runs dfmcp_verify.`
      : `Send initial Stage ${args.stage} spec_tests_sha256=${lockOut.specTestsSha256} clauses_count=${args.clauses_count}${builderCommitSha ? ` builder_commit_sha=${builderCommitSha}` : ''} to Coordinator's exact @handle via jam_send (do NOT tag the Verifier seat on initial registration) so Coordinator dispatches the complete Stage ${args.stage} verification handoff.`,
  });
}

async function handleVerify(args, config) {
  assertAllowedKeys(args, ['stage', 'commit_sha', 'spec_tests_sha256', 'spec_received_sha256'], 'dfmcp_verify');
  assertStage(args.stage, 'dfmcp_verify');
  assertNonEmptyString(args.commit_sha, 'commit_sha', 'dfmcp_verify');
  if (args.spec_tests_sha256 !== undefined) {
    assertNonEmptyString(args.spec_tests_sha256, 'spec_tests_sha256', 'dfmcp_verify');
  }
  if (args.spec_received_sha256 !== undefined) {
    assertNonEmptyString(args.spec_received_sha256, 'spec_received_sha256', 'dfmcp_verify');
  }

  const runRoot = requireRunRoot(config, 'dfmcp_verify');
  const dirs = initRunDirectories({ runRoot });
  const runId = path.basename(dirs.runRoot);

  const prevCheck = checkPreviousStageSealed(dirs, args.stage);
  if (!prevCheck.ok) {
    return toolJsonResult({
      ok: false,
      code: prevCheck.code,
      stage: args.stage,
      commit_sha: args.commit_sha,
      error: prevCheck.error,
    });
  }

  const harnessMeta = resolveHarnessMetadata(config);
  if (!harnessMeta.ok) {
    return toolJsonResult({
      ok: false,
      code: harnessMeta.code,
      stage: args.stage,
      commit_sha: args.commit_sha,
      error: harnessMeta.error,
    });
  }

  const preState = loadNormalizedState(dirs, args.stage, harnessMeta);
  if (
    !preState
    || typeof preState.spec_tests_sha256 !== 'string'
    || preState.spec_tests_sha256.length === 0
    || !Array.isArray(preState.test_files)
    || preState.test_files.length === 0
  ) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      commit_sha: args.commit_sha,
      error: `WAIT_FOR_AUDITOR: Stage ${args.stage} has no registered spec tests yet (Spec-Auditor has not called dfmcp_register_tests). Send at most ONE brief reminder to Spec-Auditor (if not already sent) and do NOT retry in a loop — wait until Spec-Auditor or Coordinator sends spec_tests_sha256, reply 'Waiting for Spec-Auditor.' now and end your turn.`,
    });
  }

  if (args.spec_tests_sha256 && args.spec_tests_sha256 !== preState.spec_tests_sha256) {
    return toolJsonResult({
      ok: false,
      code: 'STALE_TESTS',
      stage: args.stage,
      commit_sha: args.commit_sha,
      provided_spec_tests_sha256: args.spec_tests_sha256,
      current_spec_tests_sha256: preState.spec_tests_sha256,
      error: `Provided spec_tests_sha256=${args.spec_tests_sha256} does not match currently registered tests ${preState.spec_tests_sha256}. Re-verify using current spec_tests_sha256=${preState.spec_tests_sha256}.`,
    });
  }

  if (args.spec_received_sha256 && preState.spec_sha256 && args.spec_received_sha256 !== preState.spec_sha256) {
    return toolJsonResult({
      ok: false,
      code: 'SPEC_DIGEST_MISMATCH',
      stage: args.stage,
      commit_sha: args.commit_sha,
      provided_spec_received_sha256: args.spec_received_sha256,
      expected_spec_sha256: preState.spec_sha256,
      error: `Provided spec_received_sha256=${args.spec_received_sha256} does not match Stage ${args.stage} specification SHA-256 ${preState.spec_sha256}. Re-read the Stage ${args.stage} specification via dfmcp_read_spec and pass spec_received_sha256="${preState.spec_sha256}".`,
    });
  }

  const role = normalizeRole(config?.seatRole);
  if (
    config.requireVerifierSpecRead === true
    && role === 'verifier'
    && preState.spec_sha256
    && !isVerifierSpecReviewed(dirs.scratchDir, args.stage, preState.spec_sha256)
  ) {
    return toolJsonResult({
      ok: false,
      code: 'SPEC_NOT_REVIEWED',
      stage: args.stage,
      commit_sha: args.commit_sha,
      expected_spec_sha256: preState.spec_sha256,
      error: `Verifier must read the complete Stage ${args.stage} specification before calling dfmcp_verify.`,
      next_action: `Read the full Stage ${args.stage} specification via paginated dfmcp_read_spec({ stage: ${args.stage}, offset: 0, limit: 3500 }) until has_more=false, then re-call dfmcp_verify passing spec_received_sha256="${preState.spec_sha256}".`,
    });
  }

  const cumulCheck = collectCumulativeSuites(dirs, args.stage);
  if (!cumulCheck.ok) {
    return toolJsonResult({
      ok: false,
      code: cumulCheck.code,
      stage: args.stage,
      commit_sha: args.commit_sha,
      error: cumulCheck.error,
    });
  }

  const resolvedSha = git(dirs.resultDir, ['rev-parse', '--verify', `${args.commit_sha}^{commit}`], {
    allowFail: true,
  });
  const latestBranchHead = git(dirs.resultDir, ['rev-parse', '--verify', `builder/stage-${args.stage}`], {
    allowFail: true,
  });
  const wsMeta = readStageMetadataFallback(dirs.scratchDir, args.stage);
  const baseCommitSha = preState.base_commit_sha || wsMeta.baseCommitSha || null;
  const activeCandidateSha = preState.candidate_commit_sha || (latestBranchHead !== baseCommitSha ? latestBranchHead : null);
  const hasNewerBuilderCommit = Boolean(
    activeCandidateSha
    && activeCandidateSha !== baseCommitSha
    && activeCandidateSha !== resolvedSha,
  );

  if (!resolvedSha) {
    if (hasNewerBuilderCommit) {
      return toolJsonResult({
        ok: false,
        code: 'INVALID_COMMIT',
        stage: args.stage,
        commit_sha: args.commit_sha,
        latest_builder_commit_sha: activeCandidateSha,
        error: `ACTION_REQUIRED: Commit ${args.commit_sha} does not exist, but Builder ALREADY committed ${activeCandidateSha} on builder/stage-${args.stage}. Call dfmcp_verify(stage=${args.stage}, commit_sha="${activeCandidateSha}") right now!`,
      });
    }
    const looksLikeSpecHash = args.commit_sha === preState.spec_tests_sha256 || args.commit_sha.length === 64;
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

  if (hasNewerBuilderCommit) {
    return toolJsonResult({
      ok: false,
      code: 'STALE_COMMIT',
      stage: args.stage,
      commit_sha: resolvedSha,
      latest_builder_commit_sha: activeCandidateSha,
      spec_tests_sha256: preState.spec_tests_sha256,
      error: `ACTION_REQUIRED: ${resolvedSha} is an outdated commit, and Builder ALREADY committed newer commit ${activeCandidateSha}. Call dfmcp_verify(stage=${args.stage}, commit_sha="${activeCandidateSha}") right now!`,
    });
  }

  if (baseCommitSha && resolvedSha === baseCommitSha) {
    return toolJsonResult({
      ok: false,
      code: 'INVALID_COMMIT',
      stage: args.stage,
      commit_sha: resolvedSha,
      error: `Commit ${resolvedSha} is the stage base commit, not a Builder candidate commit.`,
    });
  }

  // Reconcile stale/dead active verification if present before checking cache or reserving.
  const avPre = preState.active_verification;
  if (preState.current_state === STAGE_STATES.VERIFYING && avPre) {
    const budgetMs = (avPre.budgets?.total_ms) || (config.totalVerifyTimeoutSec * 1000);
    const elapsedMs = Math.max(0, Date.now() - Date.parse(avPre.started_at || 0));
    const hbAgeMs = Math.max(0, Date.now() - Date.parse(avPre.last_heartbeat_at || avPre.started_at || 0));
    const pidDead = avPre.pid && !isPidAlive(avPre.pid);
    const timedOut = elapsedMs > budgetMs || hbAgeMs > Math.max(30_000, (config.heartbeatIntervalMs || 5000) * 6);

    if (!pidDead && !timedOut) {
      return toolJsonResult({
        ok: false,
        code: 'VERIFICATION_IN_PROGRESS',
        stage: args.stage,
        attempt_id: avPre.attempt_id,
        elapsed_ms: elapsedMs,
        remaining_budget_ms: Math.max(0, budgetMs - elapsedMs),
        error: `VERIFICATION_IN_PROGRESS: Verification attempt ${avPre.attempt_id} is already running for Stage ${args.stage}. Wait for it to finish instead of starting overlapping verification jobs.`,
      });
    }

    await reconcileDockerResources(avPre.docker_resources || {});
  }

  const budgets = {
    build_ms: config.buildTimeoutSec * 1000,
    start_ms: config.startTimeoutSec * 1000,
    health_ms: config.healthTimeoutSec * 1000,
    suite_ms: config.suiteTimeoutSec * 1000,
    official_ms: config.officialTimeoutSec * 1000,
    total_ms: config.totalVerifyTimeoutSec * 1000,
  };

  let reservation;
  try {
    reservation = withStageStateLock(dirs.scratchDir, args.stage, () => {
      let state = loadNormalizedState(dirs, args.stage, harnessMeta);
      const specLock = checkLockedSpecForStage({
        config,
        dirs,
        stage: args.stage,
        expectedSha256: state.spec_sha256 || null,
        requireExpectedSha256: true,
      });
      if (!specLock.ok) {
        return { errorPayload: { ok: false, code: specLock.code, stage: args.stage, error: specLock.error } };
      }
      const specTestsSha256 = state.spec_tests_sha256;
      const latestCumul = collectCumulativeSuites(dirs, args.stage);
      if (!latestCumul.ok) {
        return { errorPayload: { ok: false, code: latestCumul.code, stage: args.stage, error: latestCumul.error } };
      }

      // Sync state.candidate_commit_sha if discovered from git branch head during legacy migration.
      if (!state.candidate_commit_sha && resolvedSha) {
        state = transition(state, {
          type: 'CANDIDATE_COMMITTED',
          commit_sha: resolvedSha,
          base_commit_sha: state.base_commit_sha || baseCommitSha,
          timestamp: new Date().toISOString(),
        }).state;
      }
      state.cumulative_test_digests = latestCumul.digests;

      if (state.current_state === STAGE_STATES.SEALED || (state.sealed?.tag && state.sealed?.candidate_commit_sha === resolvedSha)) {
        const cachedPass = state.verifications?.[verdictKey(resolvedSha, specTestsSha256)] || {};
        return {
          immediatePayload: {
            ...cachedPass,
            ok: true,
            stage: args.stage,
            commit_sha: resolvedSha,
            spec_tests_sha256: specTestsSha256,
            cached: true,
            already_sealed: true,
            next_action: `Stage ${args.stage} is ALREADY sealed (${state.sealed?.tag}, main=${state.sealed?.main_commit_sha}). Do NOT call dfmcp_seal again; reply 'Done.'.`,
          },
        };
      }

      // Crash-recovery reconciliation if active_verification was orphaned.
      if (state.current_state === STAGE_STATES.VERIFYING && state.active_verification) {
        const av = state.active_verification;
        const budgetMs = av.budgets?.total_ms || budgets.total_ms;
        const elapsedMs = Math.max(0, Date.now() - Date.parse(av.started_at || 0));
        const pidDead = av.pid && !isPidAlive(av.pid);
        const expired = elapsedMs > budgetMs;
        if (!pidDead && !expired) {
          return {
            errorPayload: {
              ok: false,
              code: 'VERIFICATION_IN_PROGRESS',
              stage: args.stage,
              attempt_id: av.attempt_id,
              elapsed_ms: elapsedMs,
              remaining_budget_ms: Math.max(0, budgetMs - elapsedMs),
              error: `VERIFICATION_IN_PROGRESS: Verification attempt ${av.attempt_id} is already active.`,
            },
          };
        }
        const reasonCode = expired ? RESULT_CODES.TIMEOUT : RESULT_CODES.INTERRUPTED;
        const recTs = new Date().toISOString();
        const recRes = transition(state, {
          type: 'RECOVERY_RECONCILED',
          result_code: reasonCode,
          duration_ms: elapsedMs,
          reason: `Reconciled interrupted verification ${av.attempt_id} (${reasonCode})`,
          timestamp: recTs,
        });
        state = recRes.state;
        writeStageState(dirs.scratchDir, args.stage, state);
        appendEvent(dirs.scratchDir, {
          run_id: state.run_id || runId,
          stage: args.stage,
          generation: state.generation,
          revision: state.revision,
          acting_role: config.seatRole || 'verifier',
          event_type: 'RECOVERY_RECONCILED',
          previous_state: STAGE_STATES.VERIFYING,
          new_state: state.current_state,
          result_code: reasonCode,
          verification_attempt_id: av.attempt_id,
          duration_ms: elapsedMs,
          details: { reason: `Reconciled orphaned attempt (${reasonCode})` },
        });
      } else if (state.current_state === STAGE_STATES.RECOVERY) {
        if ((state.recovery_count || 0) >= config.maxRecoveries) {
          return {
            errorPayload: {
              ok: false,
              code: 'RECOVERY_LIMIT_EXCEEDED',
              stage: args.stage,
              recovery_count: state.recovery_count,
              error: `Recovery limit (${config.maxRecoveries}) exceeded for Stage ${args.stage}. Escalate to Coordinator with last_error=${state.last_error?.code || 'TIMEOUT'}.`,
            },
          };
        }
        const recTs = new Date().toISOString();
        const prevName = state.current_state;
        state = transition(state, {
          type: 'RECOVERY_RECONCILED',
          result_code: state.last_error?.code || RESULT_CODES.TIMEOUT,
          reason: 'Operator/Verifier retried after recovery state',
          timestamp: recTs,
        }).state;
        writeStageState(dirs.scratchDir, args.stage, state);
        appendEvent(dirs.scratchDir, {
          run_id: state.run_id || runId,
          stage: args.stage,
          generation: state.generation,
          revision: state.revision,
          acting_role: config.seatRole || 'verifier',
          event_type: 'RECOVERY_RECONCILED',
          previous_state: prevName,
          new_state: state.current_state,
          result_code: state.last_error?.code || RESULT_CODES.TIMEOUT,
          details: { reason: 'Entered retry from RECOVERY' },
        });
      }

      const binding = computeInputBinding({
        runId: state.run_id || runId,
        stage: args.stage,
        generation: state.generation || 1,
        specSha256: state.spec_sha256 || null,
        candidateCommitSha: resolvedSha,
        baseCommitSha: state.base_commit_sha || baseCommitSha,
        cumulativeTestDigests: latestCumul.digests,
        verificationMode: harnessMeta.verificationMode,
        challengeTrack: harnessMeta.challengeTrack,
        harnessIdentity: harnessMeta.harnessIdentity,
        harnessVersion: harnessMeta.harnessVersion,
      });
      const bDigest = bindingDigest(binding);

      if (isProofValidForBinding(state, bDigest) && isOfficialProofSatisfied(state, harnessMeta)) {
        const cachedVerdict = state.verifications?.[verdictKey(resolvedSha, specTestsSha256)] || {};
        const optPending = Boolean(config.enableOptimizer && state.optimization?.status === 'PENDING');
        const stageDir = path.join(wsMeta.builderWorktreeDir || path.join(dirs.worktreesDir, `stage-${args.stage}-builder`), `stage-${args.stage}`);
        return {
          immediatePayload: {
            ...cachedVerdict,
            ok: true,
            stage: args.stage,
            commit_sha: resolvedSha,
            spec_tests_sha256: specTestsSha256,
            binding_digest: bDigest,
            cached: true,
            ...(optPending ? { optimization_required: true, baseline_commit_sha: resolvedSha, stageDir } : {}),
            next_action: optPending
              ? `Verification PASSED for Stage ${args.stage} baseline (commit_sha=${resolvedSha}), and Optimization Gate is PENDING! Do NOT call dfmcp_seal yet. Send ONE concise jam_send to the Optimizer seat's exact @handle with stage=${args.stage}, baseline_commit_sha="${resolvedSha}", spec_sha256="${state.spec_sha256 || ''}", stageDir="${stageDir}", instructing Optimizer to read Stage ${args.stage} via dfmcp_read_spec and either commit a verified improvement or call dfmcp_complete_optimization(improved=false), then reply 'Done.'.`
              : `Verification PASSED for Stage ${args.stage}! Immediately call dfmcp_seal(stage=${args.stage}, commit_sha="${resolvedSha}", spec_tests_sha256="${specTestsSha256}") now, then notify Coordinator.`,
          },
        };
      }

      const existingVerdict = state.verifications?.[verdictKey(resolvedSha, specTestsSha256)];
      if (
        existingVerdict
        && existingVerdict.ok === false
        && existingVerdict.binding_digest === bDigest
        && ['TEST_FAILURE', 'BUILD_FAILURE', 'HEALTH_FAILURE'].includes(existingVerdict.result_code || '')
      ) {
        return {
          errorPayload: {
            ok: false,
            code: 'ALREADY_FAILED',
            stage: args.stage,
            commit_sha: resolvedSha,
            spec_tests_sha256: specTestsSha256,
            failure_phase: existingVerdict.failure_phase,
            result_code: existingVerdict.result_code,
            error: `ALREADY_FAILED: You already verified commit ${resolvedSha} against tests ${specTestsSha256} and it failed (${existingVerdict.failure_phase}). Do NOT call dfmcp_verify or dfmcp_seal again until Builder sends a NEW commit_sha or Spec-Auditor updates tests. Reply 'Done.' now and end your turn.`,
            distilled_logs: existingVerdict.distilled_logs,
          },
        };
      }

      const attemptId = `att-${args.stage}-${crypto.randomUUID().slice(0, 12)}`;
      const startTs = new Date().toISOString();
      const prevStateName = state.current_state;
      const started = transition(state, {
        type: 'VERIFICATION_STARTED',
        attempt_id: attemptId,
        pid: process.pid,
        phase: 'initializing',
        remaining_budget_ms: budgets.total_ms,
        budgets,
        input_binding: binding,
        binding_digest: bDigest,
        timestamp: startTs,
      }).state;
      writeStageState(dirs.scratchDir, args.stage, started);

      appendEvent(dirs.scratchDir, {
        run_id: started.run_id || runId,
        stage: args.stage,
        generation: started.generation,
        revision: started.revision,
        acting_role: config.seatRole || 'verifier',
        event_type: 'VERIFICATION_STARTED',
        previous_state: prevStateName,
        new_state: started.current_state,
        verification_attempt_id: attemptId,
        timestamp: startTs,
        artifact_ids: {
          commit_sha: resolvedSha,
          spec_tests_sha256: specTestsSha256,
          cumulative_test_digests: latestCumul.digests,
          binding_digest: bDigest,
        },
        details: {
          verification_mode: harnessMeta.verificationMode,
          challenge_track: harnessMeta.challengeTrack,
          harness_identity: harnessMeta.harnessIdentity,
          harness_version: harnessMeta.harnessVersion,
          budgets,
          pid: process.pid,
        },
      });

      return {
        attemptId,
        binding,
        bindingDigest: bDigest,
        suiteDirs: latestCumul.suiteDirs,
        specTestsSha256,
        startedAtMs: Date.now(),
      };
    });
  } catch (err) {
    return toolJsonResult({
      ok: false,
      code: err?.code || 'PRECONDITION_FAILED',
      stage: args.stage,
      commit_sha: resolvedSha,
      error: err.message,
    });
  }

  if (reservation.immediatePayload) {
    return toolJsonResult(reservation.immediatePayload);
  }
  if (reservation.errorPayload) {
    return toolJsonResult(reservation.errorPayload);
  }

  const { attemptId, bindingDigest: attemptBindingDigest, suiteDirs, specTestsSha256, startedAtMs } = reservation;
  const tmpWorktree = fs.mkdtempSync(path.join(os.tmpdir(), `df-verify-s${args.stage}-`));
  let isolatedRes = null;
  let officialRes = null;
  let lastProgressAtMs = 0;
  let lastDockerResources = null;

  const updateHeartbeat = (progress) => {
    if (progress?.dockerResources) {
      lastDockerResources = progress.dockerResources;
    }
    const nowMs = Date.now();
    // Avoid lock chatter on rapid test lines while still persisting key phase/test checkpoints.
    if (!progress.progressed && nowMs - lastProgressAtMs < 2000) return;
    lastProgressAtMs = nowMs;
    try {
      withStageStateLock(dirs.scratchDir, args.stage, () => {
        const cur = readRawStageState(dirs.scratchDir, args.stage);
        if (!cur || cur.current_state !== STAGE_STATES.VERIFYING || cur.active_verification?.attempt_id !== attemptId) {
          return;
        }
        const ts = new Date(nowMs).toISOString();
        const hb = transition(cur, {
          type: 'VERIFICATION_HEARTBEAT',
          attempt_id: attemptId,
          phase: progress.phase,
          current_suite: progress.currentSuite,
          current_test: progress.currentTest,
          elapsed_ms: progress.elapsedMs,
          remaining_budget_ms: progress.remainingBudgetMs,
          docker_resources: progress.dockerResources,
          progressed: progress.progressed,
          timestamp: ts,
        }).state;
        writeStageState(dirs.scratchDir, args.stage, hb);
      });
    } catch {
      // Best-effort heartbeat update must not abort active verification.
    }
  };

  const isolatedGateRunner = typeof config._isolatedGateRunner === 'function'
    ? config._isolatedGateRunner
    : runIsolatedServiceGate;
  const officialGateRunner = typeof config._officialGateRunner === 'function'
    ? config._officialGateRunner
    : runOfficialHarnessGate;

  try {
    git(dirs.resultDir, ['worktree', 'add', '--detach', tmpWorktree, resolvedSha]);
    const stageDir = path.join(tmpWorktree, `stage-${args.stage}`);

    const currentSuiteDir = suiteDirs[String(args.stage)];
    const supersededCheck = loadAndValidateSupersededTests(currentSuiteDir, args.stage, dirs);
    if (!supersededCheck.ok) {
      throw Object.assign(new Error(supersededCheck.error), { code: supersededCheck.code });
    }

    isolatedRes = await isolatedGateRunner({
      stageDir,
      stage: args.stage,
      checksRootDir: dirs.checksDir,
      suiteDirOverrides: suiteDirs,
      supersededNodeIdsByStage: supersededCheck.byStage,
      buildTimeoutSec: config.buildTimeoutSec,
      startTimeoutSec: config.startTimeoutSec,
      healthTimeoutSec: config.healthTimeoutSec,
      suiteTimeoutSec: config.suiteTimeoutSec,
      totalTimeoutSec: config.totalVerifyTimeoutSec,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      onProgress: updateHeartbeat,
    });

    if (isolatedRes?.dockerResources) {
      lastDockerResources = isolatedRes.dockerResources;
    }

    if (isolatedRes.ok && harnessMeta.verificationMode === 'official') {
      const remSec = Math.max(
        1,
        Math.min(
          config.officialTimeoutSec,
          Math.floor((config.totalVerifyTimeoutSec * 1000 - (Date.now() - startedAtMs)) / 1000),
        ),
      );
      const outDir = path.join(
        dirs.logsDir,
        `harness-stage-${args.stage}-${resolvedSha.slice(0, 12)}-${Date.now()}`,
      );
      updateHeartbeat({
        phase: 'official_harness',
        currentSuite: args.stage,
        currentTest: null,
        elapsedMs: Date.now() - startedAtMs,
        remainingBudgetMs: remSec * 1000,
        progressed: true,
      });
      officialRes = await officialGateRunner({
        harnessRoot: config.harnessRoot,
        pythonBin: config.harnessPython || 'python3',
        track: harnessMeta.challengeTrack,
        resultDir: tmpWorktree,
        stage: args.stage,
        outDir,
        healthTimeoutSec: config.healthTimeoutSec,
        timeoutSec: remSec,
      });
    }
  } catch (execErr) {
    if (lastDockerResources) {
      await reconcileDockerResources(lastDockerResources).catch(() => {});
    }
    const curState = readRawStageState(dirs.scratchDir, args.stage);
    if (curState?.active_verification?.docker_resources) {
      await reconcileDockerResources(curState.active_verification.docker_resources).catch(() => {});
    }
    const isTimeout = Boolean(execErr?.timedOut || execErr?.resultCode === RESULT_CODES.TIMEOUT);
    isolatedRes = {
      ok: false,
      resultCode: isTimeout ? GATE_RESULT_CODES.TIMEOUT : GATE_RESULT_CODES.INFRASTRUCTURE_ERROR,
      failurePhase: isTimeout ? 'timeout' : 'executor',
      networkIsolated: false,
      healthReadyMs: null,
      suites: [],
      containerLogs: '',
      error: sanitizeSecrets(execErr?.message || String(execErr)),
    };
  } finally {
    chmodRecursiveWritable(tmpWorktree);
    git(dirs.resultDir, ['worktree', 'remove', '--force', tmpWorktree], { allowFail: true });
    fs.rmSync(tmpWorktree, { recursive: true, force: true });
    git(dirs.resultDir, ['worktree', 'prune'], { allowFail: true });
  }

  const durationMs = Date.now() - startedAtMs;
  let rawResultCode = isolatedRes?.resultCode || GATE_RESULT_CODES.INFRASTRUCTURE_ERROR;
  let failurePhase = isolatedRes?.failurePhase || null;
  let failureError = isolatedRes?.error || '';
  if (isolatedRes?.ok && officialRes) {
    if (!officialRes.ok) {
      rawResultCode = officialRes.resultCode || GATE_RESULT_CODES.TEST_FAILURE;
      failurePhase = officialRes.failurePhase
        || (officialRes.timedOut
          ? 'official_harness_timeout'
          : rawResultCode === GATE_RESULT_CODES.INFRASTRUCTURE_ERROR
            ? 'official_harness_infra'
            : 'official_harness');
      failureError = [
        officialRes.startupLog || '',
        officialRes.stderr || '',
      ].filter(Boolean).join('\n')
        || `Official harness run exited ${officialRes.exitCode} (state=${officialRes.reportState ?? 'unknown'}, claimed=${officialRes.claimedStage}, overshoot=${officialRes.overshoot})`;
    } else {
      rawResultCode = RESULT_CODES.PASS;
    }
  }

  const diagnosis = rawResultCode === RESULT_CODES.PASS
    ? null
    : diagnoseFailure({
      failurePhase,
      resultCode: rawResultCode,
      text: isolatedRes?.error || '',
      containerLogs: isolatedRes?.containerLogs || '',
      suites: isolatedRes?.suites || [],
      officialRes,
      stage: args.stage,
      commitSha: resolvedSha,
      specTestsSha256,
      error: failureError,
      maxLines: 25,
    });

  const suitesSummary = (isolatedRes?.suites || []).map((s) => ({
    stage: s.stage,
    passed: s.passed,
    exit_code: s.exitCode,
    duration_ms: s.durationMs,
    timed_out: Boolean(s.timedOut),
  }));

  const officialSummary = officialRes
    ? {
      ok: officialRes.ok,
      timed_out: Boolean(officialRes.timedOut),
      result_code: officialRes.resultCode,
      failure_phase: officialRes.failurePhase ?? null,
      state: officialRes.reportState ?? null,
      exit_code: officialRes.exitCode,
      claimed_stage: officialRes.claimedStage,
      overshoot: officialRes.overshoot,
      report_path: officialRes.reportPath,
    }
    : null;

  const completed = withStageStateLock(dirs.scratchDir, args.stage, () => {
    const latestState = loadNormalizedState(dirs, args.stage, harnessMeta);
    if (!latestState || latestState.current_state !== STAGE_STATES.VERIFYING || latestState.active_verification?.attempt_id !== attemptId) {
      return {
        stale: true,
        resultCode: RESULT_CODES.STALE_RESULT,
        error: 'Verification completed after active verification slot was already superseded or reconciled.',
      };
    }

    const { digest: currentDigest } = buildCurrentBindingForState(dirs, latestState, harnessMeta);
    const ts = new Date().toISOString();
    const prevStateName = latestState.current_state;
    const isStaleByBinding = latestState.active_verification.stale || currentDigest !== attemptBindingDigest;
    const finalDiagnosis = isStaleByBinding
      ? diagnoseFailure({
        failurePhase: 'stale_inputs',
        resultCode: RESULT_CODES.STALE_RESULT,
        stage: args.stage,
        commitSha: resolvedSha,
        specTestsSha256,
      })
      : diagnosis;

    const { state: transitionedState } = transition(latestState, {
      type: 'VERIFICATION_COMPLETED',
      attempt_id: attemptId,
      result_code: rawResultCode,
      current_binding_digest: currentDigest,
      duration_ms: durationMs,
      failure_phase: isStaleByBinding ? 'stale_inputs' : failurePhase,
      network_isolated: Boolean(isolatedRes?.networkIsolated),
      health_ready_ms: isolatedRes?.healthReadyMs ?? null,
      suites: suitesSummary,
      official_harness: officialSummary,
      distilled_logs: finalDiagnosis?.distilled_logs || '',
      error: finalDiagnosis?.recommended_action || failureError,
      diagnosis: finalDiagnosis,
      timestamp: ts,
    });
    const nextState = transitionedState;
    const lastHist = nextState.verification_history[nextState.verification_history.length - 1];
    let optOutcome = null;

    if (config.enableOptimizer && !lastHist.stale) {
      const opt = nextState.optimization;
      if (lastHist.ok && (!opt || opt.status === 'NONE')) {
        nextState.optimization = {
          status: 'PENDING',
          baseline_commit_sha: resolvedSha,
          baseline_spec_tests_sha256: specTestsSha256,
          baseline_valid_proof: structuredClone(nextState.valid_proof),
          candidate_commit_sha: null,
          verify_attempts: 0,
          max_attempts: config.optimizerMaxAttempts || 2,
          summary: null,
          updated_at: ts,
        };
        optOutcome = 'REQUESTED';
      } else if (lastHist.ok && opt?.status === 'CANDIDATE_COMMITTED') {
        nextState.optimization = {
          ...opt,
          status: 'VERIFIED_IMPROVED',
          candidate_commit_sha: resolvedSha,
          verify_attempts: (opt.verify_attempts || 0) + 1,
          updated_at: ts,
        };
        optOutcome = 'VERIFIED_IMPROVED';
      } else if (
        !lastHist.ok
        && opt?.status === 'CANDIDATE_COMMITTED'
        && ['TEST_FAILURE', 'BUILD_FAILURE', 'HEALTH_FAILURE'].includes(lastHist.result_code || '')
      ) {
        const attempts = (opt.verify_attempts || 0) + 1;
        const maxAttempts = opt.max_attempts || config.optimizerMaxAttempts || 2;
        if (attempts < maxAttempts) {
          nextState.optimization = {
            ...opt,
            status: 'NEEDS_FIX',
            verify_attempts: attempts,
            updated_at: ts,
          };
          optOutcome = 'NEEDS_FIX';
        } else {
          const baseSha = opt.baseline_commit_sha;
          restoreStageWorktreeToCommit({
            scratchDir: dirs.scratchDir,
            stage: args.stage,
            commitSha: baseSha,
          });
          nextState.candidate_commit_sha = baseSha;
          nextState.valid_proof = structuredClone(opt.baseline_valid_proof);
          nextState.current_state = STAGE_STATES.VERIFIED;
          nextState.last_error = null;
          nextState.consecutive_failure_count = 0;
          nextState.same_diagnosis_count = 0;
          nextState.last_failure_signature = null;
          nextState.escalation_recommended = false;
          nextState.optimization = {
            ...opt,
            status: 'ROLLED_BACK',
            verify_attempts: attempts,
            summary: `Automatically rolled back to verified baseline ${baseSha} after ${attempts}/${maxAttempts} failed optimization verification attempts.`,
            updated_at: ts,
          };
          optOutcome = 'AUTO_ROLLED_BACK';
        }
      }
    }

    writeStageState(dirs.scratchDir, args.stage, nextState);

    appendEvent(dirs.scratchDir, {
      run_id: nextState.run_id || runId,
      stage: args.stage,
      generation: nextState.generation,
      revision: nextState.revision,
      acting_role: config.seatRole || 'verifier',
      event_type: 'VERIFICATION_COMPLETED',
      previous_state: prevStateName,
      new_state: nextState.current_state,
      result_code: lastHist.result_code,
      verification_attempt_id: attemptId,
      duration_ms: durationMs,
      timestamp: ts,
      artifact_ids: {
        commit_sha: resolvedSha,
        spec_tests_sha256: specTestsSha256,
        binding_digest: attemptBindingDigest,
        current_binding_digest: currentDigest,
      },
      details: {
        stale: lastHist.stale,
        raw_result_code: lastHist.raw_result_code,
        failure_phase: lastHist.failure_phase,
        health_ready_ms: lastHist.health_ready_ms,
        network_isolated: lastHist.network_isolated,
        diagnosis_category: finalDiagnosis?.category || null,
        diagnosis_failing_tests: finalDiagnosis?.failing_tests?.slice(0, 5) || [],
        ...(optOutcome ? { optimization_outcome: optOutcome } : {}),
      },
    });

    if (optOutcome) {
      const optEventType = optOutcome === 'REQUESTED'
        ? 'OPTIMIZATION_REQUESTED'
        : optOutcome === 'VERIFIED_IMPROVED'
          ? 'OPTIMIZATION_VERIFIED'
          : optOutcome === 'AUTO_ROLLED_BACK'
            ? 'OPTIMIZATION_ROLLED_BACK'
            : 'OPTIMIZATION_NEEDS_FIX';
      appendEvent(dirs.scratchDir, {
        run_id: nextState.run_id || runId,
        stage: args.stage,
        generation: nextState.generation,
        revision: nextState.revision,
        acting_role: config.seatRole || 'verifier',
        event_type: optEventType,
        previous_state: nextState.current_state,
        new_state: nextState.current_state,
        result_code: lastHist.result_code,
        verification_attempt_id: attemptId,
        timestamp: ts,
        artifact_ids: {
          baseline_commit_sha: nextState.optimization?.baseline_commit_sha || null,
          candidate_commit_sha: nextState.optimization?.candidate_commit_sha || null,
          spec_tests_sha256: specTestsSha256,
        },
        details: {
          optimization_status: nextState.optimization?.status || null,
          verify_attempts: nextState.optimization?.verify_attempts || 0,
        },
      });
    }

    return {
      stale: lastHist.stale,
      resultCode: lastHist.result_code,
      ok: lastHist.ok,
      state: nextState,
      diagnosis: finalDiagnosis,
      record: lastHist,
      optOutcome,
    };
  });

  if (completed.stale || completed.resultCode === RESULT_CODES.STALE_RESULT) {
    return toolJsonResult({
      ok: false,
      code: RESULT_CODES.STALE_RESULT,
      result_code: RESULT_CODES.STALE_RESULT,
      stale: true,
      stage: args.stage,
      attempt_id: attemptId,
      commit_sha: resolvedSha,
      spec_tests_sha256: specTestsSha256,
      current_state: completed.state?.current_state,
      latest_commit_sha: completed.state?.candidate_commit_sha || null,
      current_spec_tests_sha256: completed.state?.spec_tests_sha256 || null,
      error: completed.error || `STALE_RESULT: Inputs changed while verification ${attemptId} was running. Stale result discarded; re-run dfmcp_verify against current inputs.`,
      next_action: `Do NOT seal stale commit ${resolvedSha}. Re-run dfmcp_verify(stage=${args.stage}, commit_sha="${completed.state?.candidate_commit_sha || resolvedSha}"${completed.state?.spec_tests_sha256 ? `, spec_tests_sha256="${completed.state.spec_tests_sha256}"` : ''}) against current inputs.`,
    });
  }

  const ok = Boolean(completed.ok);
  const optOutcome = completed.optOutcome || null;
  const stageDirForOpt = path.join(
    wsMeta.builderWorktreeDir || path.join(dirs.worktreesDir, `stage-${args.stage}-builder`),
    `stage-${args.stage}`,
  );
  const currentStagePassed = suitesSummary.find((s) => s.stage === args.stage)?.passed === true;
  const failedEarlierStages = suitesSummary.filter((s) => s.stage < args.stage && s.passed === false).map((s) => s.stage);
  const hasSupersededCandidate = Boolean(
    !ok
    && args.stage > 1
    && completed.resultCode === RESULT_CODES.TEST_FAILURE
    && currentStagePassed
    && failedEarlierStages.length > 0,
  );
  const supersededGuidance = hasSupersededCandidate
    ? ` NOTE FOR COORDINATOR & SPEC-AUDITOR: Stage ${args.stage} suite passed while ONLY frozen earlier suite(s) [${failedEarlierStages.join(', ')}] failed. If Stage ${args.stage}'s spec explicitly relaxes or supersedes a rule tested by Stage ${failedEarlierStages.join(', ')}, Coordinator should direct Spec-Auditor to declare ONLY those superseded node IDs with reason in Stage ${args.stage} superseded_tests.json (e.g. {"superseded":[{"stage":${failedEarlierStages[0]},"nodeid":"test_stage_${failedEarlierStages[0]}.py::test_...","reason":"..."}]}) via dfmcp_write_file, ensure test_stage_${args.stage}.py covers the new contract, and call dfmcp_register_tests.`
    : '';

  let nextAction;
  if (optOutcome === 'REQUESTED') {
    nextAction = `Verification PASSED for Stage ${args.stage} baseline (commit_sha=${resolvedSha})! Optimization Gate is enabled and PENDING — do NOT call dfmcp_seal yet. Immediately send ONE concise jam_send to the Optimizer seat's exact @handle with stage=${args.stage}, baseline_commit_sha="${resolvedSha}", spec_sha256="${completed.state.spec_sha256 || ''}", stageDir="${stageDirForOpt}", instructing Optimizer to read Stage ${args.stage} via dfmcp_read_spec and either commit a verified improvement or call dfmcp_complete_optimization(improved=false), then reply 'Done.'.`;
  } else if (optOutcome === 'VERIFIED_IMPROVED') {
    nextAction = `Optimized Stage ${args.stage} candidate PASSED verification! Immediately call dfmcp_seal(stage=${args.stage}, commit_sha="${resolvedSha}", spec_tests_sha256="${specTestsSha256}") now, then notify Coordinator.`;
  } else if (optOutcome === 'NEEDS_FIX') {
    nextAction = `Optimization candidate FAILED (${completed.resultCode} / ${completed.record.failure_phase}) for Stage ${args.stage}! Send ONE concise jam_send to the Optimizer seat's exact @handle (NOT Builder) with failure_phase="${completed.record.failure_phase}" and the verbatim distilled_logs so Optimizer fixes it (1 retry remaining) or calls dfmcp_complete_optimization(improved=false) to restore verified baseline ${completed.state.optimization?.baseline_commit_sha}, then reply 'Done.'.`;
  } else if (optOutcome === 'AUTO_ROLLED_BACK') {
    const baseSha = completed.state.optimization?.baseline_commit_sha;
    nextAction = `Optimization candidate FAILED attempt ${completed.state.optimization?.verify_attempts}/${completed.state.optimization?.max_attempts} for Stage ${args.stage}; automatically rolled back worktree and proof to verified baseline commit_sha=${baseSha}. Immediately call dfmcp_seal(stage=${args.stage}, commit_sha="${baseSha}", spec_tests_sha256="${specTestsSha256}") now, then notify Coordinator.`;
  } else if (ok) {
    nextAction = `Verification PASSED for Stage ${args.stage}! Immediately call dfmcp_seal(stage=${args.stage}, commit_sha="${resolvedSha}", spec_tests_sha256="${specTestsSha256}") now, then notify Coordinator.`;
  } else if (completed.state.current_state === STAGE_STATES.RECOVERY) {
    nextAction = `Verification hit ${completed.resultCode} (${completed.record.failure_phase}) for Stage ${args.stage} (not an application test failure; Docker resources cleaned up; recovery_count=${completed.state.recovery_count || 0}). Send ONE concise jam_send to Coordinator's exact @handle reporting this infrastructure/recovery status and wait: a bounded retry (up to 2 recovery retries per pair) on this same (commit_sha, spec_tests_sha256) pair is permitted if Coordinator instructs retry, then reply 'Done.'.`;
  } else if (completed.state.escalation_recommended) {
    nextAction = `Verification FAILED (${completed.resultCode} / ${completed.record.failure_phase}, consecutive=${completed.state.consecutive_failure_count}, same_diagnosis=${completed.state.same_diagnosis_count}) for Stage ${args.stage}. Escalate to Coordinator's exact @handle via jam_send with the repeated error pattern and attempted commit hashes (or wait for new Builder/Spec-Auditor inputs), then reply 'Done.'.${supersededGuidance}`;
  } else if (hasSupersededCandidate) {
    nextAction = `Verification FAILED (${completed.resultCode} / ${completed.record.failure_phase}) in Stage ${failedEarlierStages.join(', ')} while Stage ${args.stage} passed. Report to Coordinator's exact @handle (and if regression, also Builder's @handle) with failure_phase="${completed.record.failure_phase}" and distilled_logs.${supersededGuidance} Then reply 'Done.'.`;
  } else {
    nextAction = `Verification FAILED (${completed.resultCode} / ${completed.record.failure_phase}) for Stage ${args.stage}! Immediately call jam_send to Builder's exact @handle with failure_phase="${completed.record.failure_phase}" and the verbatim distilled_logs, then reply 'Done.'.`;
  }

  return toolJsonResult({
    ok,
    ...(ok ? {} : { code: completed.resultCode }),
    result_code: completed.resultCode,
    stage: args.stage,
    attempt_id: attemptId,
    commit_sha: resolvedSha,
    spec_tests_sha256: specTestsSha256,
    binding_digest: attemptBindingDigest,
    current_state: completed.state.current_state,
    verified_at: completed.record.completed_at,
    duration_ms: durationMs,
    network_isolated: completed.record.network_isolated,
    health_ready_ms: completed.record.health_ready_ms,
    failure_phase: completed.record.failure_phase,
    consecutive_failure_count: completed.state.consecutive_failure_count || 0,
    same_diagnosis_count: completed.state.same_diagnosis_count || 0,
    escalation_recommended: Boolean(completed.state.escalation_recommended),
    ...(optOutcome === 'REQUESTED' ? { optimization_required: true, baseline_commit_sha: resolvedSha, stageDir: stageDirForOpt } : {}),
    ...(optOutcome === 'AUTO_ROLLED_BACK' ? { auto_rolled_back: true, baseline_commit_sha: completed.state.optimization?.baseline_commit_sha || null } : {}),
    ...(completed.state.optimization ? {
      optimization: {
        status: completed.state.optimization.status,
        baseline_commit_sha: completed.state.optimization.baseline_commit_sha,
        candidate_commit_sha: completed.state.optimization.candidate_commit_sha,
        verify_attempts: completed.state.optimization.verify_attempts,
        max_attempts: completed.state.optimization.max_attempts,
      },
    } : {}),
    suites: suitesSummary,
    official_harness: officialSummary,
    diagnosis: completed.diagnosis,
    distilled_logs: completed.diagnosis?.distilled_logs || '',
    next_action: nextAction,
  });
}

async function handleSeal(args, config) {
  assertAllowedKeys(args, ['stage', 'commit_sha', 'spec_tests_sha256'], 'dfmcp_seal');
  assertStage(args.stage, 'dfmcp_seal');
  assertNonEmptyString(args.commit_sha, 'commit_sha', 'dfmcp_seal');
  assertNonEmptyString(args.spec_tests_sha256, 'spec_tests_sha256', 'dfmcp_seal');

  const runRoot = requireRunRoot(config, 'dfmcp_seal');
  const dirs = initRunDirectories({ runRoot });
  const runId = path.basename(dirs.runRoot);

  const harnessMeta = resolveHarnessMetadata(config);
  if (!harnessMeta.ok) {
    return toolJsonResult({
      ok: false,
      code: harnessMeta.code,
      stage: args.stage,
      commit_sha: args.commit_sha,
      spec_tests_sha256: args.spec_tests_sha256,
      error: harnessMeta.error,
    });
  }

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

  const maxStages = config.maxStages || DEFAULT_MAX_STAGES;
  const followUp = args.stage < maxStages
    ? `starts Stage ${args.stage + 1}`
    : 'confirms all stages are complete';
  const sealKey = `${dirs.runRoot}::${args.stage}`;
  const sealToken = crypto.randomUUID().slice(0, 12);

  const sealPrep = withStageStateLock(dirs.scratchDir, args.stage, () => {
    let state = loadNormalizedState(dirs, args.stage, harnessMeta);
    if (!state) {
      return { error: { ok: false, code: 'PROOF_REQUIRED', error: `No stage state found for Stage ${args.stage}.` } };
    }

    const specLock = checkLockedSpecForStage({
      config,
      dirs,
      stage: args.stage,
      expectedSha256: state.spec_sha256 || null,
      requireExpectedSha256: true,
    });
    if (!specLock.ok) {
      return { error: { ok: false, code: specLock.code, stage: args.stage, error: specLock.error } };
    }

    if (state.current_state === STAGE_STATES.SEALED || (state.sealed?.tag && (state.sealed.main_commit_sha || state.sealed.mainCommitSha))) {
      const sealedMain = state.sealed.main_commit_sha || state.sealed.mainCommitSha;
      const sealedCand = state.sealed.candidate_commit_sha || state.candidate_commit_sha;
      if (sealedCand !== resolvedSha || state.sealed.spec_tests_sha256 !== args.spec_tests_sha256) {
        return {
          error: {
            ok: false,
            code: 'STAGE_SEALED',
            error: `Stage ${args.stage} is already sealed (${state.sealed.tag}) for commit=${sealedCand}, tests=${state.sealed.spec_tests_sha256}; refusing to re-seal for (${resolvedSha}, ${args.spec_tests_sha256}).`,
          },
        };
      }
      appendEvent(dirs.scratchDir, {
        run_id: state.run_id || runId,
        stage: args.stage,
        generation: state.generation,
        revision: state.revision,
        acting_role: config.seatRole || 'verifier',
        event_type: 'STAGE_SEALED_IDEMPOTENT',
        previous_state: state.current_state,
        new_state: state.current_state,
        artifact_ids: {
          main_commit_sha: sealedMain,
          candidate_commit_sha: sealedCand,
          tag: state.sealed.tag,
        },
      });
      return {
        alreadySealed: true,
        payload: {
          ok: true,
          already_sealed: true,
          stage: args.stage,
          main_commit_sha: sealedMain,
          candidate_commit_sha: sealedCand,
          tag: state.sealed.tag,
          next_action: `Stage ${args.stage} is ALREADY SEALED (${state.sealed.tag}, main=${sealedMain})! Do NOT seal again; send ONE jam_send to Coordinator's exact @handle if not already notified so Coordinator ${followUp}, then reply 'Done.'.`,
        },
      };
    }

    if (state.current_state === STAGE_STATES.SEALING) {
      const liveHolder = activeSeals.has(sealKey)
        || (state.active_seal?.pid && state.active_seal.pid !== process.pid && isPidAlive(state.active_seal.pid));
      if (liveHolder) {
        return {
          error: {
            ok: false,
            code: 'SEALING_IN_PROGRESS',
            error: `SEALING_IN_PROGRESS: Another seal operation is actively running for Stage ${args.stage}. Wait for it to finish.`,
          },
        };
      }
    }

    const latestCumul = collectCumulativeSuites(dirs, args.stage);
    if (!latestCumul.ok) {
      return { error: { ok: false, code: latestCumul.code, error: latestCumul.error } };
    }

    if (state.candidate_commit_sha && state.candidate_commit_sha !== resolvedSha) {
      return {
        error: {
          ok: false,
          code: 'PROOF_REQUIRED',
          error: `Outdated commit ${resolvedSha}; current candidate commit is ${state.candidate_commit_sha}.`,
        },
      };
    }
    if (state.spec_tests_sha256 !== args.spec_tests_sha256) {
      return {
        error: {
          ok: false,
          code: 'PROOF_REQUIRED',
          error: `Test digest ${args.spec_tests_sha256} does not match currently registered tests ${state.spec_tests_sha256}.`,
        },
      };
    }

    const wsMeta = readStageMetadataFallback(dirs.scratchDir, args.stage);
    const expectedBase = state.base_commit_sha || wsMeta.baseCommitSha || null;
    const currentBinding = computeInputBinding({
      runId: state.run_id || runId,
      stage: args.stage,
      generation: state.generation || 1,
      specSha256: state.spec_sha256 || null,
      candidateCommitSha: resolvedSha,
      baseCommitSha: expectedBase,
      cumulativeTestDigests: latestCumul.digests,
      verificationMode: harnessMeta.verificationMode,
      challengeTrack: harnessMeta.challengeTrack,
      harnessIdentity: harnessMeta.harnessIdentity,
      harnessVersion: harnessMeta.harnessVersion,
    });
    const currentDigest = bindingDigest(currentBinding);

    if (!isProofValidForBinding(state, currentDigest) || !isOfficialProofSatisfied(state, harnessMeta)) {
      return {
        error: {
          ok: false,
          code: 'PROOF_REQUIRED',
          error: `No valid passing dfmcp_verify proof matches ALL current inputs for Stage ${args.stage} (${resolvedSha}, ${args.spec_tests_sha256}). Run dfmcp_verify first.`,
        },
      };
    }

    if (config.enableOptimizer && (!state.optimization || state.optimization.status === 'PENDING' || state.optimization.status === 'NONE')) {
      const stageDir = path.join(wsMeta.builderWorktreeDir || path.join(dirs.worktreesDir, `stage-${args.stage}-builder`), `stage-${args.stage}`);
      return {
        error: {
          ok: false,
          code: 'OPTIMIZATION_PENDING',
          error: `OPTIMIZATION_PENDING: Stage ${args.stage} baseline (${resolvedSha}) has not completed the Optimization Gate yet. Hand off to the Optimizer seat first before calling dfmcp_seal.`,
          next_action: `Do NOT seal yet. Send ONE concise jam_send to the Optimizer seat's exact @handle with stage=${args.stage}, baseline_commit_sha="${resolvedSha}", spec_sha256="${state.spec_sha256 || ''}", stageDir="${stageDir}", then reply 'Done.'.`,
        },
      };
    }

    // Check Builder branch tip, worktree cleanliness, and main base BEFORE transitioning to SEALING.
    const branchHead = git(dirs.resultDir, ['rev-parse', '--verify', `refs/heads/builder/stage-${args.stage}`], { allowFail: true });
    if (branchHead && branchHead !== resolvedSha) {
      return {
        error: {
          ok: false,
          code: 'STALE_COMMIT',
          error: `STALE_COMMIT: Builder branch builder/stage-${args.stage} is at ${branchHead}, not verified commit ${resolvedSha}.`,
        },
      };
    }
    const wtDir = wsMeta.builderWorktreeDir || path.join(dirs.worktreesDir, `stage-${args.stage}-builder`);
    if (fs.existsSync(wtDir) && fs.existsSync(path.join(wtDir, '.git'))) {
      const wtStatus = git(wtDir, ['status', '--porcelain', '--untracked-files=all'], { allowFail: true });
      if (wtStatus && wtStatus.trim().length > 0) {
        return {
          error: {
            ok: false,
            code: 'DIRTY_WORKTREE',
            error: `DIRTY_WORKTREE: Builder worktree has unsaved modifications (${wtStatus.split('\n')[0]}). Refusing to seal or delete unsaved work; Builder must dfmcp_commit and Verifier must re-verify.`,
          },
        };
      }
    }
    if (expectedBase) {
      const mainHead = git(dirs.resultDir, ['rev-parse', 'HEAD']);
      const candTree = git(dirs.resultDir, ['rev-parse', `${resolvedSha}^{tree}`]);
      const mainTree = git(dirs.resultDir, ['rev-parse', `${mainHead}^{tree}`]);
      const p1 = git(dirs.resultDir, ['rev-parse', '--verify', `${mainHead}^1`], { allowFail: true });
      const p2 = git(dirs.resultDir, ['rev-parse', '--verify', `${mainHead}^2`], { allowFail: true });
      const isExpectedMerge = mainHead !== expectedBase && p1 === expectedBase && p2 === resolvedSha && mainTree === candTree;
      if (mainHead !== expectedBase && !isExpectedMerge) {
        return {
          error: {
            ok: false,
            code: 'BASE_COMMIT_DRIFT',
            error: `BASE_COMMIT_DRIFT: main HEAD is ${mainHead} (expected base ${expectedBase} or exact verified merge of ${resolvedSha}).`,
          },
        };
      }
    }

    const activeSealMeta = {
      pid: process.pid,
      token: sealToken,
      started_at: new Date().toISOString(),
      binding_digest: currentDigest,
    };

    if (state.current_state === STAGE_STATES.VERIFIED) {
      const ts = activeSealMeta.started_at;
      const sealingState = transition(state, {
        type: 'SEALING_STARTED',
        binding: currentDigest,
        active_seal: activeSealMeta,
        timestamp: ts,
      }).state;
      writeStageState(dirs.scratchDir, args.stage, sealingState);
      appendEvent(dirs.scratchDir, {
        run_id: sealingState.run_id || runId,
        stage: args.stage,
        generation: sealingState.generation,
        revision: sealingState.revision,
        acting_role: config.seatRole || 'verifier',
        event_type: 'SEALING_STARTED',
        previous_state: state.current_state,
        new_state: sealingState.current_state,
        verification_attempt_id: state.valid_proof?.attempt_id || null,
        timestamp: ts,
        artifact_ids: {
          candidate_commit_sha: resolvedSha,
          spec_tests_sha256: args.spec_tests_sha256,
          binding_digest: currentDigest,
        },
      });
    } else if (state.current_state === STAGE_STATES.SEALING) {
      state.active_seal = activeSealMeta;
      writeStageState(dirs.scratchDir, args.stage, state);
    }

    activeSeals.add(sealKey);
    return { proceed: true, bindingDigest: currentDigest, expectedBaseCommitSha: expectedBase };
  });

  if (sealPrep.error) {
    return toolJsonResult({
      ...sealPrep.error,
      stage: args.stage,
      commit_sha: resolvedSha,
      spec_tests_sha256: args.spec_tests_sha256,
    });
  }
  if (sealPrep.alreadySealed) {
    return toolJsonResult(sealPrep.payload);
  }

  let sealed;
  try {
    try {
      sealed = sealStageToMain({
        resultDir: dirs.resultDir,
        scratchDir: dirs.scratchDir,
        stage: args.stage,
        commitSha: resolvedSha,
        expectedBaseCommitSha: sealPrep.expectedBaseCommitSha || undefined,
      });
    } catch (err) {
      const msg = sanitizeSecrets(err?.message || String(err));
      let code = 'SEAL_FAILED';
      if (msg.includes('DIRTY_WORKTREE:')) code = 'DIRTY_WORKTREE';
      else if (msg.includes('BASE_COMMIT_DRIFT:')) code = 'BASE_COMMIT_DRIFT';
      else if (msg.includes('STALE_COMMIT:')) code = 'STALE_COMMIT';
      else if (msg.includes('SEAL_TREE_MISMATCH:')) code = 'SEAL_TREE_MISMATCH';
      else if (msg.includes('SEAL_HYGIENE_FAILED')) code = 'SEAL_HYGIENE_FAILED';
      else if (msg.includes('TAG_EXISTS:')) code = 'TAG_EXISTS';

      withStageStateLock(dirs.scratchDir, args.stage, () => {
        const cur = loadNormalizedState(dirs, args.stage, harnessMeta);
        if (cur && cur.current_state === STAGE_STATES.SEALING) {
          const ts = new Date().toISOString();
          const failed = transition(cur, {
            type: 'SEALING_FAILED',
            code,
            error: msg,
            timestamp: ts,
          }).state;
          writeStageState(dirs.scratchDir, args.stage, failed);
          appendEvent(dirs.scratchDir, {
            run_id: failed.run_id || runId,
            stage: args.stage,
            generation: failed.generation,
            revision: failed.revision,
            acting_role: config.seatRole || 'verifier',
            event_type: 'SEALING_FAILED',
            previous_state: STAGE_STATES.SEALING,
            new_state: failed.current_state,
            result_code: code,
            timestamp: ts,
            details: { code, error: msg },
          });
        }
      });
      return toolJsonResult({
        ok: false,
        code,
        stage: args.stage,
        commit_sha: resolvedSha,
        spec_tests_sha256: args.spec_tests_sha256,
        error: msg,
        next_action: code === 'DIRTY_WORKTREE' || code === 'STALE_COMMIT' || code === 'SEAL_HYGIENE_FAILED'
          ? `Sealing stopped (${code}) for Stage ${args.stage}. Send ONE concise jam_send to Builder's exact @handle to commit/fix in stage-${args.stage}/ and re-verify, then reply 'Done.'.`
          : `Sealing failed (${code}) for Stage ${args.stage}. Report to Coordinator instead of retrying blindly, then reply 'Done.'.`,
      });
    }

    withStageStateLock(dirs.scratchDir, args.stage, () => {
      const cur = loadNormalizedState(dirs, args.stage, harnessMeta);
      const ts = new Date().toISOString();
      const prevName = cur?.current_state || STAGE_STATES.SEALING;
      const finalState = cur?.current_state === STAGE_STATES.SEALING
        ? transition(cur, {
          type: 'STAGE_SEALED',
          main_commit_sha: sealed.mainCommitSha,
          candidate_commit_sha: sealed.candidateCommitSha,
          tag: sealed.tag,
          spec_tests_sha256: args.spec_tests_sha256,
          timestamp: ts,
        }).state
        : cur;

      if (finalState) {
        writeStageState(dirs.scratchDir, args.stage, finalState);
        appendEvent(dirs.scratchDir, {
          run_id: finalState.run_id || runId,
          stage: args.stage,
          generation: finalState.generation,
          revision: finalState.revision,
          acting_role: config.seatRole || 'verifier',
          event_type: 'STAGE_SEALED',
          previous_state: prevName,
          new_state: STAGE_STATES.SEALED,
          result_code: RESULT_CODES.PASS,
          verification_attempt_id: finalState.sealed?.attempt_id || null,
          timestamp: ts,
          artifact_ids: {
            main_commit_sha: sealed.mainCommitSha,
            candidate_commit_sha: sealed.candidateCommitSha,
            tag: sealed.tag,
            spec_tests_sha256: args.spec_tests_sha256,
            binding_digest: sealPrep.bindingDigest,
          },
          details: { recovered: Boolean(sealed.recovered) },
        });
      }
    });
  } finally {
    activeSeals.delete(sealKey);
  }

  // Idempotent MEMORY.md entry (deduplicates/replaces by stage cleanly via memory-channel).
  const sealedNote = `main=${sealed.mainCommitSha.slice(0, 12)} tests=${args.spec_tests_sha256.slice(0, 12)}`;
  appendStageMemory({
    scratchDir: dirs.scratchDir,
    stage: args.stage,
    commitSha: sealed.candidateCommitSha,
    tag: sealed.tag,
    notes: sealedNote,
  });

  return toolJsonResult({
    ok: true,
    stage: args.stage,
    ...(sealed.recovered ? { recovered: true } : {}),
    current_state: STAGE_STATES.SEALED,
    main_commit_sha: sealed.mainCommitSha,
    candidate_commit_sha: sealed.candidateCommitSha,
    tag: sealed.tag,
    next_action: `Stage ${args.stage} is SEALED (${sealed.tag}, main=${sealed.mainCommitSha})! Immediately send ONE jam_send to Coordinator's exact @handle (NOT Builder) reporting tag=${sealed.tag} and main_commit_sha=${sealed.mainCommitSha} so Coordinator ${followUp}, then reply 'Done.'.`,
  });
}

function buildRoleScopedNextAction(state, role, { maxStages = DEFAULT_MAX_STAGES, specLocked = false } = {}) {
  if (!state) {
    if (role === 'coordinator' || role === 'all' || !role) {
      return specLocked
        ? 'Call dfmcp_prepare({ stage: 1 }) WITHOUT spec_text (locked spec is on disk) and read it via dfmcp_read_spec({ stage: 1 }).'
        : 'Call dfmcp_prepare({ stage: 1, spec_text: "..." }) to begin Stage 1.';
    }
    return 'Wait for Coordinator to prepare Stage 1.';
  }
  const s = state.current_state;
  if (s === STAGE_STATES.SEALED) {
    if (state.stage < maxStages) {
      if (role === 'coordinator' || role === 'all' || !role) {
        return specLocked
          ? `Stage ${state.stage} is SEALED. Call dfmcp_prepare({ stage: ${state.stage + 1} }) WITHOUT spec_text (locked spec is on disk) and read it via dfmcp_read_spec({ stage: ${state.stage + 1} }).`
          : `Stage ${state.stage} is SEALED. Call dfmcp_prepare(${state.stage + 1}) to begin Stage ${state.stage + 1}.`;
      }
      return `Stage ${state.stage} is SEALED. Wait for Coordinator to prepare Stage ${state.stage + 1}.`;
    }
    return `All requested stages (${maxStages}/${maxStages}) completed and sealed. Run complete.`;
  }
  if (s === STAGE_STATES.READY && (role === 'verifier' || role === 'all' || !role)) {
    return `Both inputs ready. Run dfmcp_verify(stage=${state.stage}, commit_sha="${state.candidate_commit_sha}", spec_tests_sha256="${state.spec_tests_sha256}").`;
  }
  if (s === STAGE_STATES.VERIFIED && (role === 'verifier' || role === 'all' || !role)) {
    if (state.optimization?.status === 'PENDING') {
      return `Baseline verified (${state.candidate_commit_sha}). Hand off Stage ${state.stage} to Optimizer before sealing.`;
    }
    return `Proof verified. Run dfmcp_seal(stage=${state.stage}, commit_sha="${state.candidate_commit_sha}", spec_tests_sha256="${state.spec_tests_sha256}").`;
  }
  if (role === 'optimizer' && state.optimization?.status === 'PENDING') {
    return `Read Stage ${state.stage} via dfmcp_read_spec, benchmark baseline vs distinct challengers in /tmp, then call dfmcp_commit (if verified gain) or dfmcp_complete_optimization(improved=false).`;
  }
  if (role === 'optimizer' && state.optimization?.status === 'NEEDS_FIX') {
    return `Fix the reported optimization failure in stage-${state.stage}/ via dfmcp_write_file + dfmcp_commit, or call dfmcp_complete_optimization(improved=false) to restore verified baseline.`;
  }
  if (s === STAGE_STATES.NEEDS_FIX && (role === 'builder' || role === 'all' || !role)) {
    return `Fix reported failure inside stage-${state.stage}/ via dfmcp_write_file and commit via dfmcp_commit.`;
  }
  if (s === STAGE_STATES.RECOVERY) {
    return role === 'coordinator' || role === 'all' || !role
      ? `Stage ${state.stage} is in RECOVERY (${state.last_error?.code || 'INFRASTRUCTURE_ERROR'}). Inspect error and coordinate recovery.`
      : `Stage ${state.stage} is in RECOVERY (${state.last_error?.code || 'INFRASTRUCTURE_ERROR'}). Wait for Coordinator guidance or updated inputs.`;
  }
  if (s === STAGE_STATES.VERIFYING && state.active_verification) {
    return `Verification attempt ${state.active_verification.attempt_id} running in phase ${state.active_verification.phase}.`;
  }
  return `Current state is ${s}.`;
}

async function handleStatus(args, config) {
  assertAllowedKeys(args, ['stage'], 'dfmcp_status');
  if (args.stage !== undefined) {
    assertStage(args.stage, 'dfmcp_status');
  }

  const runRoot = requireRunRoot(config, 'dfmcp_status');
  const dirs = initRunDirectories({ runRoot });
  const role = normalizeRole(config?.seatRole);
  const maxStages = config.maxStages || DEFAULT_MAX_STAGES;
  const harnessMeta = resolveHarnessMetadata(config);

  const stagesOverview = {};
  let firstOpenStage = null;
  let highestSealedStage = null;
  for (let s = 1; s <= maxStages; s += 1) {
    const st = loadNormalizedState(dirs, s, harnessMeta.ok ? harnessMeta : null);
    if (!st) continue;
    const isSealed = Boolean(st.sealed?.tag || st.current_state === STAGE_STATES.SEALED);
    stagesOverview[String(s)] = {
      current_state: st.current_state || (isSealed ? STAGE_STATES.SEALED : 'LEGACY'),
      sealed: isSealed,
      tag: st.sealed?.tag ?? null,
    };
    if (!isSealed && firstOpenStage === null) {
      firstOpenStage = s;
    }
    if (isSealed) {
      highestSealedStage = s;
    }
  }

  const runComplete = Boolean(firstOpenStage === null && highestSealedStage !== null && highestSealedStage >= maxStages);
  const nextStage = firstOpenStage === null
    ? (highestSealedStage === null ? 1 : (highestSealedStage < maxStages ? highestSealedStage + 1 : null))
    : null;
  const targetStage = args.stage || firstOpenStage || highestSealedStage || 1;
  const st = loadNormalizedState(dirs, targetStage, harnessMeta.ok ? harnessMeta : null);
  const specFile = persistedSpecPath(dirs.scratchDir, targetStage);
  const specExists = fs.existsSync(specFile);
  const specLocked = isSpecLockedMode(config, dirs);
  const auditorContractField = role === 'spec-auditor' ? { gate_contract: AUDITOR_GATE_CONTRACT } : {};

  if (!st) {
    return toolJsonResult({
      ok: true,
      run_id: path.basename(dirs.runRoot),
      stage: targetStage,
      max_stages: maxStages,
      run_complete: runComplete,
      next_stage: nextStage,
      current_state: null,
      spec_available: specExists,
      spec_locked: specLocked,
      ...auditorContractField,
      readiness: { candidate_ready: false, tests_ready: false, ready_to_verify: false, verifier_spec_reviewed: false },
      allowed_actions: getAllowedActions(null, role, { maxStages }),
      next_action: buildRoleScopedNextAction(null, role, { maxStages, specLocked }),
      stages_overview: stagesOverview,
    });
  }

  const candidateReady = Boolean(st.candidate_commit_sha);
  const testsReady = Boolean(st.spec_tests_sha256);
  const currentState = st.current_state || STAGE_STATES.PREPARED;
  const readyToVerify = Boolean(
    candidateReady
    && testsReady
    && [STAGE_STATES.READY, STAGE_STATES.NEEDS_FIX, STAGE_STATES.RECOVERY].includes(currentState),
  );
  const verifierSpecReviewed = isVerifierSpecReviewed(dirs.scratchDir, targetStage, st.spec_sha256 || null);
  const lastError = st.last_error
    ? {
      code: st.last_error.code || null,
      phase: st.last_error.phase || null,
      message: sanitizeSecrets(st.last_error.message || ''),
      at: st.last_error.at || null,
    }
    : null;

  return toolJsonResult({
    ok: true,
    run_id: st.run_id || path.basename(dirs.runRoot),
    stage: st.stage || targetStage,
    max_stages: maxStages,
    run_complete: runComplete,
    next_stage: nextStage,
    generation: st.generation || 1,
    revision: st.revision || 1,
    current_state: currentState,
    spec_sha256: st.spec_sha256 || null,
    spec_available: specExists,
    spec_locked: specLocked,
    ...auditorContractField,
    readiness: {
      candidate_ready: candidateReady,
      tests_ready: testsReady,
      ready_to_verify: readyToVerify,
      verifier_spec_reviewed: verifierSpecReviewed,
    },
    artifacts: {
      base_commit_sha: st.base_commit_sha || null,
      candidate_commit_sha: st.candidate_commit_sha || null,
      spec_tests_sha256: st.spec_tests_sha256 || null,
      clauses_count: st.clauses_count || 0,
      cumulative_test_digests: st.cumulative_test_digests || {},
      sealed_tag: st.sealed?.tag || null,
      main_commit_sha: st.sealed?.main_commit_sha || st.sealed?.mainCommitSha || null,
      // Keep raw test file names hidden from Builder for strict blind isolation.
      ...(role === 'spec-auditor' || role === 'verifier' || role === 'all' || !role
        ? { test_files: st.test_files || [] }
        : {}),
    },
    verification: {
      valid_proof_binding_digest: st.valid_proof?.binding_digest || null,
      active_verification: st.active_verification
        ? {
          attempt_id: st.active_verification.attempt_id,
          phase: st.active_verification.phase,
          current_suite: st.active_verification.current_suite,
          current_test: st.active_verification.current_test,
          elapsed_ms: st.active_verification.elapsed_ms,
          remaining_budget_ms: st.active_verification.remaining_budget_ms,
          last_heartbeat_at: st.active_verification.last_heartbeat_at,
          stale: Boolean(st.active_verification.stale),
        }
        : null,
      attempts: (st.verification_history || []).length,
    },
    retries: {
      failure_count: st.failure_count || 0,
      consecutive_failure_count: st.consecutive_failure_count || 0,
      same_diagnosis_count: st.same_diagnosis_count || 0,
      escalation_recommended: Boolean(st.escalation_recommended),
      infrastructure_error_count: st.infrastructure_error_count || 0,
      timeout_count: st.timeout_count || 0,
      recovery_count: st.recovery_count || 0,
      successful_recovery_count: st.successful_recovery_count || 0,
      confirmed_escalation_count: st.confirmed_escalation_count || 0,
    },
    last_error: lastError,
    ...(st.optimization ? {
      optimization: {
        status: st.optimization.status,
        baseline_commit_sha: st.optimization.baseline_commit_sha,
        candidate_commit_sha: st.optimization.candidate_commit_sha,
        verify_attempts: st.optimization.verify_attempts || 0,
        max_attempts: st.optimization.max_attempts || 2,
        summary: st.optimization.summary || null,
      },
    } : {}),
    allowed_actions: getAllowedActions(st, role, { maxStages }),
    next_action: buildRoleScopedNextAction(st, role, { maxStages, specLocked }),
    stages_overview: stagesOverview,
  });
}

async function handleReadSpec(args, config) {
  assertAllowedKeys(args, ['stage', 'offset', 'limit'], 'dfmcp_read_spec');
  assertStage(args.stage, 'dfmcp_read_spec');
  const offset = args.offset === undefined ? 0 : args.offset;
  const limit = args.limit === undefined ? 8192 : args.limit;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error('dfmcp_read_spec: offset must be an integer >= 0');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 65536) {
    throw new Error('dfmcp_read_spec: limit must be an integer between 1 and 65536');
  }

  const runRoot = requireRunRoot(config, 'dfmcp_read_spec');
  const dirs = initRunDirectories({ runRoot });
  const role = normalizeRole(config?.seatRole);
  const prevCheck = checkPreviousStageSealed(dirs, args.stage);
  if (!prevCheck.ok) {
    return toolJsonResult({
      ok: false,
      code: 'STAGE_ORDER_VIOLATION',
      stage: args.stage,
      error: prevCheck.error,
    });
  }

  const stageState = readRawStageState(dirs.scratchDir, args.stage);
  const isCoordOrAll = role === 'coordinator' || role === 'all' || !role;
  if (!isCoordOrAll && !stageState) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      error: `Stage ${args.stage} has not been prepared yet. Wait for Coordinator to call dfmcp_prepare(${args.stage}).`,
    });
  }

  const specLock = checkLockedSpecForStage({
    config,
    dirs,
    stage: args.stage,
    expectedSha256: stageState?.spec_sha256 || null,
  });
  if (!specLock.ok) {
    return toolJsonResult({
      ok: false,
      code: specLock.code,
      stage: args.stage,
      error: specLock.error,
    });
  }

  const specFile = persistedSpecPath(dirs.scratchDir, args.stage);
  if (!fs.existsSync(specFile) && isCoordOrAll && config.specDir) {
    const cfgSpecPath = path.join(path.resolve(config.specDir), `stage-${args.stage}.md`);
    if (fs.existsSync(cfgSpecPath) && fs.statSync(cfgSpecPath).isFile()) {
      atomicWriteFileSync(specFile, fs.readFileSync(cfgSpecPath, 'utf8'));
    }
  }
  let fullText = fs.existsSync(specFile) ? fs.readFileSync(specFile, 'utf8') : null;
  if (fullText === null && isCoordOrAll && typeof specLock.canonicalText === 'string') {
    fullText = specLock.canonicalText;
  }
  if (fullText === null) {
    return toolJsonResult({
      ok: false,
      code: 'PRECONDITION_FAILED',
      stage: args.stage,
      error: `Specification for Stage ${args.stage} has not been persisted yet. Coordinator must call dfmcp_prepare(${args.stage}) first.`,
    });
  }

  const codePoints = Array.from(fullText);
  const totalChars = codePoints.length;
  const boundedOffset = Math.min(offset, totalChars);
  const slice = codePoints.slice(boundedOffset, boundedOffset + limit);
  const chunk = slice.join('');
  const nextOffset = boundedOffset + slice.length;
  const hasMore = nextOffset < totalChars;
  const specSha = sha256Hex(fullText);

  if (role === 'verifier') {
    recordVerifierSpecRead({
      scratchDir: dirs.scratchDir,
      stage: args.stage,
      specSha,
      totalChars,
      boundedOffset,
      nextOffset,
      hasMore,
    });
  }

  return toolJsonResult({
    ok: true,
    stage: args.stage,
    spec_sha256: specSha,
    total_chars: totalChars,
    total_bytes: Buffer.byteLength(fullText, 'utf8'),
    offset: boundedOffset,
    limit,
    returned_chars: slice.length,
    has_more: hasMore,
    next_offset: hasMore ? nextOffset : null,
    ...(hasMore && isCoordOrAll ? {
      next_action: `Send this chunk via jam_send and IMMEDIATELY call dfmcp_read_spec({ stage: ${args.stage}, offset: ${nextOffset}, limit: ${limit} }) in this SAME turn — do NOT reply 'Done.' until has_more=false and the final part is sent.`,
    } : {}),
    ...(role === 'spec-auditor' || role === 'all' || !role ? { gate_contract: AUDITOR_GATE_CONTRACT } : {}),
    content: chunk,
  });
}

export async function handleToolCall(params, config) {
  const name = params?.name;
  const args = params?.arguments ?? {};
  const role = normalizeRole(config?.seatRole);
  const strict = isStrictRoleMode(config);

  if (!isAuthorizedRole(role, strict)) {
    return toolJsonResult({
      ok: false,
      code: 'ROLE_FORBIDDEN',
      role: role || '(unset)',
      tool: String(name),
      allowed_tools: [],
      error: `Seat role '${role || '(unset)'}' is unknown or unauthorized.`,
    });
  }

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

  const maxStages = config?.maxStages || DEFAULT_MAX_STAGES;
  if (args && args.stage !== undefined && Number.isInteger(args.stage) && args.stage > maxStages) {
    return toolJsonResult({
      ok: false,
      code: 'STAGE_OUT_OF_RANGE',
      stage: args.stage,
      max_stages: maxStages,
      tool: String(name),
      error: `STAGE_OUT_OF_RANGE: Stage ${args.stage} exceeds configured max_stages=${maxStages} for this run.`,
    });
  }

  switch (name) {
    case 'dfmcp_prepare':
      return handlePrepare(args, config);
    case 'dfmcp_write_file':
      return handleWriteFile(args, config);
    case 'dfmcp_commit':
      return handleCommit(args, config);
    case 'dfmcp_complete_optimization':
      return handleCompleteOptimization(args, config);
    case 'dfmcp_register_tests':
      return handleRegisterTests(args, config);
    case 'dfmcp_verify':
      return handleVerify(args, config);
    case 'dfmcp_seal':
      return handleSeal(args, config);
    case 'dfmcp_status':
      return handleStatus(args, config);
    case 'dfmcp_read_spec':
      return handleReadSpec(args, config);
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
            sendResult(msg.id, {
              tools: getToolsForRole(config.seatRole, { strictRoles: config.strictRoles }),
            });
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
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: sanitizeSecrets(err.message) }) }],
          });
        } else {
          sendError(msg.id, -32603, sanitizeSecrets(err.message));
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
