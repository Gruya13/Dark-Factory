import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CPUS = '2';
export const DEFAULT_MEMORY = '3g';
export const DEFAULT_PORT = 8080;
export const DEFAULT_BUILD_TIMEOUT_SEC = 180;
export const DEFAULT_START_TIMEOUT_SEC = 60;
export const DEFAULT_HEALTH_TIMEOUT_SEC = 60;
export const DEFAULT_SUITE_TIMEOUT_SEC = 180;
export const DEFAULT_OFFICIAL_TIMEOUT_SEC = 300;
export const DEFAULT_TOTAL_VERIFY_TIMEOUT_SEC = 480;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5000;
export const DEFAULT_RUNNER_IMAGE = 'df-harness-runner';

export const GATE_RESULT_CODES = Object.freeze({
  PASS: 'PASS',
  TEST_FAILURE: 'TEST_FAILURE',
  BUILD_FAILURE: 'BUILD_FAILURE',
  HEALTH_FAILURE: 'HEALTH_FAILURE',
  INFRASTRUCTURE_ERROR: 'INFRASTRUCTURE_ERROR',
  TIMEOUT: 'TIMEOUT',
  INTERRUPTED: 'INTERRUPTED',
});

const activeGateResources = new Map();
const TERMINATION_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const SIGNAL_CODES = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
let signalHandlersAttached = false;

function runDockerSync(args) {
  try {
    execFileSync('docker', args, { stdio: 'ignore', timeout: 10_000 });
  } catch {
    // Best-effort emergency cleanup during signal termination.
  }
}

function cleanupAllActiveGatesSync() {
  for (const entry of activeGateResources.values()) {
    for (const runnerName of entry.runnerNames) {
      runDockerSync(['rm', '-f', runnerName]);
    }
    for (const probeName of entry.probeNames) {
      runDockerSync(['rm', '-f', probeName]);
    }
    if (entry.containerName) {
      runDockerSync(['rm', '-f', entry.containerName]);
    }
    if (entry.networkName) {
      runDockerSync(['network', 'rm', entry.networkName]);
    }
    if (entry.imageTag && !entry.keepImage) {
      runDockerSync(['rmi', '-f', entry.imageTag]);
    }
  }
  activeGateResources.clear();
}

function detachSignalHandlers() {
  if (!signalHandlersAttached) return;
  for (const sig of TERMINATION_SIGNALS) {
    process.off(sig, onTerminationSignal);
  }
  signalHandlersAttached = false;
}

function onTerminationSignal(sig) {
  cleanupAllActiveGatesSync();
  detachSignalHandlers();
  process.exit(128 + (SIGNAL_CODES[sig] || 15));
}

function registerGateResource(suffix, entry) {
  activeGateResources.set(suffix, entry);
  if (!signalHandlersAttached) {
    for (const sig of TERMINATION_SIGNALS) {
      process.on(sig, onTerminationSignal);
    }
    signalHandlersAttached = true;
  }
}

function unregisterGateResource(suffix) {
  activeGateResources.delete(suffix);
  if (activeGateResources.size === 0) {
    detachSignalHandlers();
  }
}

function execCmd(command, args, { cwd, timeoutMs = 120_000, env, onStdoutLine, onStderrLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let outRem = '';
    let errRem = '';
    let timedOut = false;
    let forceKillTimer = null;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        // Send SIGTERM first so harnesses/runners can clean up Docker containers in finally blocks.
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited.
        }
        forceKillTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
        }, 5000);
      }, timeoutMs)
      : null;

    child.stdout.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stdout += s;
      if (onStdoutLine) {
        outRem += s;
        let nl = outRem.indexOf('\n');
        while (nl !== -1) {
          onStdoutLine(outRem.slice(0, nl));
          outRem = outRem.slice(nl + 1);
          nl = outRem.indexOf('\n');
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderr += s;
      if (onStderrLine) {
        errRem += s;
        let nl = errRem.indexOf('\n');
        while (nl !== -1) {
          onStderrLine(errRem.slice(0, nl));
          errRem = errRem.slice(nl + 1);
          nl = errRem.indexOf('\n');
        }
      }
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (onStdoutLine && outRem.length > 0) onStdoutLine(outRem);
      if (onStderrLine && errRem.length > 0) onStderrLine(errRem);
      if (timedOut) {
        const err = new Error(`${command} ${args.slice(0, 3).join(' ')} timed out after ${Math.round(timeoutMs / 1000)}s`);
        err.stdout = stdout;
        err.stderr = stderr;
        err.timedOut = true;
        reject(err);
        return;
      }
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Synchronously or asynchronously clean up tracked Docker resources left by a timed-out or crashed run.
 */
export async function reconcileDockerResources(dockerResources = {}) {
  const removed = [];
  if (dockerResources.suffix) {
    const proc = await execCmd(
      'docker',
      ['ps', '-a', '--filter', `label=df.gate.suffix=${dockerResources.suffix}`, '--format', '{{.Names}}'],
      { timeoutMs: 15_000 },
    ).catch(() => ({ exitCode: 1, stdout: '' }));
    if (proc.exitCode === 0 && proc.stdout) {
      for (const name of proc.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
        await forceRemoveContainer(name);
        removed.push(name);
      }
    }
  }
  for (const name of dockerResources.runnerNames || []) {
    await forceRemoveContainer(name);
    removed.push(name);
  }
  for (const name of dockerResources.probeNames || []) {
    await forceRemoveContainer(name);
    removed.push(name);
  }
  if (dockerResources.containerName) {
    await forceRemoveContainer(dockerResources.containerName);
    removed.push(dockerResources.containerName);
  }
  if (dockerResources.networkName) {
    await execCmd('docker', ['network', 'rm', dockerResources.networkName], { timeoutMs: 15_000 }).catch(() => {});
  }
  if (dockerResources.imageTag && !dockerResources.keepImage) {
    await execCmd('docker', ['rmi', '-f', dockerResources.imageTag], { timeoutMs: 30_000 }).catch(() => {});
  }
  return { removed: [...new Set(removed)] };
}

function hasNestedGit(dirPath) {
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    const stat = fs.lstatSync(cur);
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    for (const entry of fs.readdirSync(cur)) {
      const full = path.join(cur, entry);
      if (entry === '.git') return full;
      const childStat = fs.lstatSync(full);
      if (!childStat.isSymbolicLink() && childStat.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return null;
}

/**
 * Validate Stage N prerequisites before spending time on docker build.
 */
export function checkStageDockerPrerequisites(stageDir) {
  const absDir = path.resolve(stageDir);
  const problems = [];

  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    problems.push(`Stage directory does not exist: ${absDir}`);
    return { ok: false, problems };
  }

  for (const required of ['Dockerfile', 'RUN.md']) {
    const target = path.join(absDir, required);
    if (!fs.existsSync(target) || fs.lstatSync(target).isSymbolicLink() || !fs.statSync(target).isFile()) {
      problems.push(`Missing or invalid ${required} in ${absDir}`);
    }
  }

  const nestedGit = hasNestedGit(absDir);
  if (nestedGit) {
    problems.push(`Nested .git entry forbidden inside stage folder: ${path.relative(absDir, nestedGit)}`);
  }

  return { ok: problems.length === 0, problems };
}

function isDockerInfrastructureError(errOrText) {
  if (!errOrText) return false;
  if (typeof errOrText === 'object') {
    const code = String(errOrText.code || '').toUpperCase();
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ECONNREFUSED') {
      return true;
    }
  }
  const msg = String(
    typeof errOrText === 'string'
      ? errOrText
      : `${errOrText.message || ''}\n${errOrText.stderr || ''}\n${errOrText.stdout || ''}`,
  ).toLowerCase();
  return (
    msg.includes('cannot connect to the docker daemon')
    || msg.includes('is the docker daemon running')
    || msg.includes('docker.sock')
    || msg.includes('docker: command not found')
    || msg.includes('spawn docker enoent')
    || msg.includes('error during connect')
    || msg.includes('permission denied while trying to connect to the docker daemon')
  );
}

/**
 * Build a stage Docker image (`--network=none` by default per official Dark Factory hackathon offline build rule).
 */
export async function buildStageImage(
  stageDir,
  { tag, noCache = false, pull = false, offlineBuild = true, timeoutSec = DEFAULT_BUILD_TIMEOUT_SEC, dockerBin = 'docker' } = {},
) {
  const absDir = path.resolve(stageDir);
  const imageTag = tag || `df-stage/${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const args = ['build', '-t', imageTag];
  if (offlineBuild) args.push('--network=none');
  if (noCache) args.push('--no-cache');
  if (pull) args.push('--pull');
  args.push('-f', path.join(absDir, 'Dockerfile'), absDir);

  const startedAt = Date.now();
  let proc;
  try {
    proc = await execCmd(dockerBin, args, { timeoutMs: Math.max(1000, Math.round(timeoutSec * 1000)) });
  } catch (err) {
    if (err.timedOut) {
      err.resultCode = GATE_RESULT_CODES.TIMEOUT;
    } else if (isDockerInfrastructureError(err)) {
      err.resultCode = GATE_RESULT_CODES.INFRASTRUCTURE_ERROR;
    }
    throw err;
  }
  const durationMs = Date.now() - startedAt;

  if (proc.exitCode !== 0) {
    const err = new Error(`docker build failed (exit ${proc.exitCode}):\n${proc.stdout}\n${proc.stderr}`);
    err.stdout = proc.stdout;
    err.stderr = proc.stderr;
    err.resultCode = isDockerInfrastructureError(proc)
      ? GATE_RESULT_CODES.INFRASTRUCTURE_ERROR
      : GATE_RESULT_CODES.BUILD_FAILURE;
    throw err;
  }

  return { imageTag, durationMs, stdout: proc.stdout, stderr: proc.stderr };
}

async function isContainerRunning(containerName) {
  const proc = await execCmd('docker', ['inspect', '-f', '{{.State.Running}}', containerName], {
    timeoutMs: 30_000,
  });
  return proc.exitCode === 0 && proc.stdout.trim() === 'true';
}

async function getContainerLogs(containerName, tail = 80) {
  const proc = await execCmd('docker', ['logs', '--tail', String(tail), containerName], {
    timeoutMs: 30_000,
  });
  return `--- container logs (${containerName}) ---\n${proc.stdout}${proc.stderr}`;
}

async function forceRemoveContainer(containerName) {
  await execCmd('docker', ['rm', '-f', containerName], { timeoutMs: 30_000 }).catch(() => {});
}

async function waitHealthyInsideNetwork({
  baseUrl,
  networkName,
  containerName,
  runnerImage,
  healthTimeoutSec,
  suffix = 'health',
  gateEntry = null,
}) {
  const startedAt = Date.now();
  const deadline = startedAt + healthTimeoutSec * 1000;
  let lastError = 'no response';
  let attempt = 0;

  const probeScript = [
    'import httpx, sys',
    `r = httpx.get(${JSON.stringify(`${baseUrl}/health`)}, timeout=2.0)`,
    'ok = False',
    'try:\n    d = r.json()\n    ok = (r.status_code == 200 and isinstance(d, dict) and d.get("status") == "ok")\nexcept Exception:\n    ok = False',
    'if ok:\n    sys.exit(0)',
    'print(f\'expected HTTP 200 JSON {{"status":"ok"}}, got HTTP {r.status_code} body={r.text[:160]}\', file=sys.stderr)',
    'sys.exit(1)',
  ].join('\n');

  while (Date.now() < deadline) {
    if (!(await isContainerRunning(containerName))) {
      throw new Error(`Container ${containerName} exited before becoming healthy`);
    }
    attempt += 1;
    const probeName = `df-probe-${suffix}-h${attempt}`;
    gateEntry?.probeNames.add(probeName);
    let probe;
    try {
      probe = await execCmd(
        'docker',
        [
          'run', '--rm',
          '--name', probeName,
          '--label', 'df.gate=1',
          '--label', `df.gate.suffix=${suffix}`,
          '--network', networkName,
          runnerImage,
          'python', '-c', probeScript,
        ],
        { timeoutMs: 15_000 },
      );
    } finally {
      await forceRemoveContainer(probeName);
      gateEntry?.probeNames.delete(probeName);
    }
    if (probe.exitCode === 0) {
      return Date.now() - startedAt;
    }
    lastError = (probe.stderr || probe.stdout).trim().slice(-200) || `exit ${probe.exitCode}`;
    await new Promise((r) => setTimeout(r, 500));
  }

  throw new Error(`Service failed health check at ${baseUrl}/health within ${healthTimeoutSec}s (last: ${lastError})`);
}

async function probeOutboundBlocked({ networkName, runnerImage, suffix = 'net', gateEntry = null }) {
  const probeScript = [
    'import socket, sys',
    'try:',
    "    s = socket.create_connection(('1.1.1.1', 443), timeout=1.5)",
    '    s.close()',
    '    sys.exit(1)',
    'except OSError:',
    '    sys.exit(0)',
  ].join('\n');

  const probeName = `df-probe-${suffix}-net`;
  gateEntry?.probeNames.add(probeName);
  try {
    const proc = await execCmd(
      'docker',
      [
        'run', '--rm',
        '--name', probeName,
        '--label', 'df.gate=1',
        '--label', `df.gate.suffix=${suffix}`,
        '--network', networkName,
        runnerImage,
        'python', '-c', probeScript,
      ],
      { timeoutMs: 15_000 },
    );
    return proc.exitCode === 0;
  } finally {
    await forceRemoveContainer(probeName);
    gateEntry?.probeNames.delete(probeName);
  }
}

function resolveStageCheckDir(checksRootDir, stageNum) {
  if (!checksRootDir) return null;
  const absRoot = path.resolve(checksRootDir);
  if (!fs.existsSync(absRoot)) return null;
  for (const name of [`stage-${stageNum}`, `stage_${stageNum}`]) {
    const candidate = path.join(absRoot, name);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      const hasPy = fs.readdirSync(candidate).some((f) => f.endsWith('.py'));
      if (hasPy) return candidate;
    }
  }
  return null;
}

function writeHelperPytestPlugin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-gate-plugin-'));
  const pluginCode = [
    'import json',
    'import os',
    'import pytest',
    '',
    'def pytest_addoption(parser):',
    '    for flag, default in (',
    '        ("--base-url", os.environ.get("BASE_URL", "")),',
    '        ("--implementation-stage", os.environ.get("IMPLEMENTATION_STAGE", "1")),',
    '    ):',
    '        try:',
    '            parser.addoption(flag, default=default)',
    '        except ValueError:',
    '            pass',
    '',
    '@pytest.fixture',
    'def base_url(request):',
    '    val = ""',
    '    try:',
    '        val = request.config.getoption("--base-url")',
    '    except Exception:',
    '        pass',
    '    return val or os.environ.get("BASE_URL", "")',
    '',
    '@pytest.fixture',
    'def implementation_stage(request):',
    '    val = ""',
    '    try:',
    '        val = request.config.getoption("--implementation-stage")',
    '    except Exception:',
    '        pass',
    '    return int(val or os.environ.get("IMPLEMENTATION_STAGE", "1"))',
    '',
    'def pytest_collection_modifyitems(config, items):',
    '    raw = os.environ.get("DF_DESELECT_NODEIDS", "").strip()',
    '    if not raw:',
    '        return',
    '    targets = {str(x).lstrip("./") for x in json.loads(raw)}',
    '    if not targets:',
    '        return',
    '    kept = []',
    '    deselected = []',
    '    for item in items:',
    '        nid = item.nodeid.lstrip("./")',
    '        if nid in targets:',
    '            deselected.append(item)',
    '        else:',
    '            kept.append(item)',
    '    if deselected:',
    '        if not kept:',
    '            raise pytest.UsageError("DF_DESELECT_NODEIDS cannot deselect all tests in an earlier stage suite")',
    '        config.hook.pytest_deselected(items=deselected)',
    '        items[:] = kept',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'df_gate_plugin.py'), pluginCode, 'utf8');
  return dir;
}

/**
 * Run Stage N build + offline --internal container + /health + cumulative 1..N pytest suites,
 * enforcing configurable per-phase and total verification budgets with heartbeat/progress updates.
 */
export async function runIsolatedServiceGate({
  stageDir,
  stage,
  checksRootDir,
  runnerImage = DEFAULT_RUNNER_IMAGE,
  cpus = DEFAULT_CPUS,
  memory = DEFAULT_MEMORY,
  port = DEFAULT_PORT,
  buildTimeoutSec = DEFAULT_BUILD_TIMEOUT_SEC,
  startTimeoutSec = DEFAULT_START_TIMEOUT_SEC,
  healthTimeoutSec = DEFAULT_HEALTH_TIMEOUT_SEC,
  suiteTimeoutSec = DEFAULT_SUITE_TIMEOUT_SEC,
  totalTimeoutSec = DEFAULT_TOTAL_VERIFY_TIMEOUT_SEC,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  onProgress = null,
  suiteDirOverrides = null,
  supersededNodeIdsByStage = null,
  noCache = false,
  pull = false,
  keepImage = false,
  env = {},
  verifyNoInternet = true,
  dockerBin = 'docker',
}) {
  if (!Number.isInteger(stage) || stage < 1 || stage > 8) {
    throw new Error(`Invalid stage ${String(stage)}: expected integer 1..8`);
  }

  const gateStartedAt = Date.now();
  const totalBudgetMs = Math.max(1000, Math.round(totalTimeoutSec * 1000));
  const totalDeadlineMs = gateStartedAt + totalBudgetMs;
  const remainingSec = (capSec) => {
    const remMs = totalDeadlineMs - Date.now();
    if (remMs <= 0) return 0;
    return Math.min(capSec, Math.max(0.5, remMs / 1000));
  };

  const prereq = checkStageDockerPrerequisites(stageDir);
  if (!prereq.ok) {
    return {
      ok: false,
      resultCode: GATE_RESULT_CODES.BUILD_FAILURE,
      stage,
      baseUrl: null,
      healthReadyMs: null,
      networkIsolated: false,
      suites: [],
      containerLogs: '',
      failurePhase: 'prerequisites',
      error: prereq.problems.join('; '),
      elapsedMs: Date.now() - gateStartedAt,
      lastTest: null,
      dockerResources: null,
    };
  }

  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const plannedImageTag = `df-stage/${suffix}`;
  const networkName = `df-gate-${suffix}`;
  const containerName = `df-svc-${suffix}`;
  const baseUrl = `http://${containerName}:${port}`;

  let imageTag = plannedImageTag;
  let networkCreated = false;
  let containerCreated = false;
  let pluginDir = null;
  let currentPhase = 'build';
  let currentSuiteNum = null;
  let lastTestId = null;

  const gateEntry = {
    containerName: null,
    runnerNames: new Set(),
    probeNames: new Set(),
    networkName: null,
    imageTag: plannedImageTag,
    keepImage,
  };
  registerGateResource(suffix, gateEntry);

  const dockerResourcesSnapshot = () => ({
    suffix,
    containerName: gateEntry.containerName,
    networkName: gateEntry.networkName,
    imageTag,
    keepImage,
  });

  const emitProgress = async (extra = {}) => {
    if (typeof onProgress !== 'function') return;
    try {
      await onProgress({
        phase: extra.phase ?? currentPhase,
        currentSuite: extra.currentSuite ?? currentSuiteNum,
        currentTest: extra.currentTest ?? lastTestId,
        elapsedMs: Date.now() - gateStartedAt,
        remainingBudgetMs: Math.max(0, totalDeadlineMs - Date.now()),
        dockerResources: dockerResourcesSnapshot(),
        progressed: extra.progressed ?? true,
      });
    } catch {
      // Progress listeners must never abort verification.
    }
  };

  const heartbeatTimer = heartbeatIntervalMs > 0 && typeof onProgress === 'function'
    ? setInterval(() => {
      void emitProgress({ progressed: false });
    }, heartbeatIntervalMs)
    : null;

  const result = {
    ok: false,
    resultCode: GATE_RESULT_CODES.PASS,
    stage,
    baseUrl,
    healthReadyMs: null,
    networkIsolated: false,
    suites: [],
    containerLogs: '',
    failurePhase: null,
    error: null,
    elapsedMs: 0,
    lastTest: null,
    dockerResources: dockerResourcesSnapshot(),
  };

  try {
    await emitProgress({ phase: 'build' });
    const buildCap = remainingSec(buildTimeoutSec);
    if (buildCap <= 0) {
      result.resultCode = GATE_RESULT_CODES.TIMEOUT;
      result.failurePhase = 'build';
      result.error = `Total verification budget (${totalTimeoutSec}s) exhausted before build`;
      return result;
    }

    try {
      const built = await buildStageImage(stageDir, {
        tag: plannedImageTag,
        noCache,
        pull,
        timeoutSec: buildCap,
        dockerBin,
      });
      imageTag = built.imageTag;
    } catch (err) {
      result.resultCode = err.resultCode || (err.timedOut ? GATE_RESULT_CODES.TIMEOUT : GATE_RESULT_CODES.BUILD_FAILURE);
      result.failurePhase = result.resultCode === GATE_RESULT_CODES.INFRASTRUCTURE_ERROR ? 'docker' : 'build';
      result.error = err.message;
      return result;
    }

    currentPhase = 'network';
    await emitProgress({ phase: 'network' });
    const netProc = await execCmd('docker', ['network', 'create', '--internal', networkName], { timeoutMs: 30_000 });
    if (netProc.exitCode !== 0) {
      result.resultCode = GATE_RESULT_CODES.INFRASTRUCTURE_ERROR;
      result.failurePhase = 'network';
      result.error = `Failed to create internal network ${networkName}: ${netProc.stderr}`;
      return result;
    }
    networkCreated = true;
    gateEntry.networkName = networkName;

    currentPhase = 'start';
    await emitProgress({ phase: 'start' });
    const startCapMs = Math.max(1000, Math.round(remainingSec(startTimeoutSec) * 1000));
    const runArgs = [
      'run', '-d',
      '--name', containerName,
      '--label', 'df.gate=1',
      '--label', `df.gate.suffix=${suffix}`,
      '--cpus', String(cpus),
      '--memory', String(memory),
      '--network', networkName,
      '-e', `PORT=${port}`,
    ];
    for (const [k, v] of Object.entries(env)) {
      runArgs.push('-e', `${k}=${v}`);
    }
    runArgs.push(imageTag);

    gateEntry.containerName = containerName;
    let runProc;
    try {
      runProc = await execCmd('docker', runArgs, { timeoutMs: startCapMs });
    } catch (err) {
      result.resultCode = err.timedOut ? GATE_RESULT_CODES.TIMEOUT : GATE_RESULT_CODES.INFRASTRUCTURE_ERROR;
      result.failurePhase = 'start';
      result.error = err.message;
      return result;
    }
    if (runProc.exitCode !== 0) {
      result.resultCode = GATE_RESULT_CODES.HEALTH_FAILURE;
      result.failurePhase = 'start';
      result.error = `docker run failed: ${runProc.stderr}`;
      return result;
    }
    containerCreated = true;

    currentPhase = 'health';
    await emitProgress({ phase: 'health' });
    const healthCap = remainingSec(healthTimeoutSec);
    if (healthCap <= 0) {
      result.resultCode = GATE_RESULT_CODES.TIMEOUT;
      result.failurePhase = 'health';
      result.error = `Total verification budget (${totalTimeoutSec}s) exhausted before health check`;
      return result;
    }
    try {
      result.healthReadyMs = await waitHealthyInsideNetwork({
        baseUrl,
        networkName,
        containerName,
        runnerImage,
        healthTimeoutSec: healthCap,
        suffix,
        gateEntry,
      });
    } catch (err) {
      result.resultCode = GATE_RESULT_CODES.HEALTH_FAILURE;
      result.failurePhase = 'health';
      result.error = err.message;
      return result;
    }

    if (verifyNoInternet) {
      result.networkIsolated = await probeOutboundBlocked({ networkName, runnerImage, suffix, gateEntry });
      if (!result.networkIsolated) {
        result.resultCode = GATE_RESULT_CODES.INFRASTRUCTURE_ERROR;
        result.failurePhase = 'network';
        result.error = 'Internal Docker network allowed outbound connection unexpectedly';
        return result;
      }
    }

    currentPhase = 'suites';
    pluginDir = writeHelperPytestPlugin();
    for (let k = 1; k <= stage; k += 1) {
      const overrideDir = suiteDirOverrides && suiteDirOverrides[String(k)]
        ? path.resolve(suiteDirOverrides[String(k)])
        : null;
      const suiteDir = overrideDir && fs.existsSync(overrideDir)
        ? overrideDir
        : resolveStageCheckDir(checksRootDir, k);
      if (!suiteDir) continue;

      currentSuiteNum = k;
      await emitProgress({ phase: 'suites', currentSuite: k });
      const suiteCapSec = remainingSec(suiteTimeoutSec);
      if (suiteCapSec <= 0) {
        result.resultCode = GATE_RESULT_CODES.TIMEOUT;
        result.failurePhase = 'suites';
        result.error = `Total verification budget (${totalTimeoutSec}s) exhausted before stage-${k} suite`;
        return result;
      }

      const t0 = Date.now();
      const runnerName = `df-run-${suffix}-s${k}`;
      gateEntry.runnerNames.add(runnerName);
      let proc;
      let timedOut = false;
      const onSuiteLine = (line) => {
        const m = /^(\S+\.py::\S+)\s+(?:PASSED|FAILED|ERROR|SKIPPED)/.exec(line.trim());
        if (m) {
          lastTestId = m[1];
          result.lastTest = lastTestId;
          void emitProgress({ phase: 'suites', currentSuite: k, currentTest: lastTestId, progressed: true });
        }
      };

      const deselectList = k < stage && Array.isArray(supersededNodeIdsByStage?.[String(k)])
        ? supersededNodeIdsByStage[String(k)]
        : [];
      const dockerRunArgs = [
        'run', '--rm',
        '--name', runnerName,
        '--label', 'df.gate=1',
        '--label', `df.gate.suffix=${suffix}`,
        '--network', networkName,
        '-v', `${suiteDir}:/tests:ro`,
        '-v', `${pluginDir}:/df_plugin:ro`,
        '-e', 'PYTHONPATH=/df_plugin',
        '-e', `BASE_URL=${baseUrl}`,
        '-e', `IMPLEMENTATION_STAGE=${stage}`,
        ...(deselectList.length > 0 ? ['-e', `DF_DESELECT_NODEIDS=${JSON.stringify(deselectList)}`] : []),
        '-e', 'PYTHONDONTWRITEBYTECODE=1',
        '-e', 'PYTEST_DISABLE_PLUGIN_AUTOLOAD=1',
        '-e', 'PYTHONUNBUFFERED=1',
        '-e', 'COLUMNS=200',
        '-w', '/tests',
        runnerImage,
        'python', '-m', 'pytest', '-p', 'df_gate_plugin', '-v', '--tb=short', '--base-url', baseUrl, '--implementation-stage', String(stage), '.',
      ];
      try {
        proc = await execCmd(
          'docker',
          dockerRunArgs,
          { timeoutMs: Math.max(500, Math.round(suiteCapSec * 1000)), onStdoutLine: onSuiteLine, onStderrLine: onSuiteLine },
        );
      } catch (err) {
        timedOut = Boolean(err.timedOut);
        proc = {
          exitCode: timedOut ? 124 : 1,
          stdout: err.stdout || '',
          stderr: [err.stderr || '', err.message].filter(Boolean).join('\n'),
        };
      } finally {
        await forceRemoveContainer(runnerName);
        gateEntry.runnerNames.delete(runnerName);
      }

      const suiteRes = {
        stage: k,
        suiteDir,
        exitCode: proc.exitCode,
        stdout: proc.stdout,
        stderr: proc.stderr,
        durationMs: Date.now() - t0,
        passed: proc.exitCode === 0 && !timedOut,
        timedOut,
        lastTest: lastTestId,
      };
      result.suites.push(suiteRes);
      if (timedOut && !result.failurePhase) {
        result.resultCode = GATE_RESULT_CODES.TIMEOUT;
        result.failurePhase = 'suites';
        result.error = `Cumulative suite stage-${k} timed out after ${Math.round(suiteCapSec)}s${lastTestId ? ` near ${lastTestId}` : ''}`;
        break;
      }
      if (!suiteRes.passed && !result.failurePhase) {
        result.resultCode = GATE_RESULT_CODES.TEST_FAILURE;
        result.failurePhase = 'suites';
        result.error = `Cumulative suite stage-${k} failed with exit code ${proc.exitCode}`;
      }
    }

    result.ok = result.failurePhase === null;
    if (result.ok) {
      result.resultCode = GATE_RESULT_CODES.PASS;
    }
    return result;
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    for (const runnerName of gateEntry.runnerNames) {
      await forceRemoveContainer(runnerName);
    }
    for (const probeName of gateEntry.probeNames) {
      await forceRemoveContainer(probeName);
    }
    if (containerCreated) {
      try {
        result.containerLogs = await getContainerLogs(containerName);
      } catch {
        // Ignore log capture errors during teardown.
      }
    }
    await forceRemoveContainer(containerName);
    if (networkCreated || gateEntry.networkName) {
      await execCmd('docker', ['network', 'rm', networkName], { timeoutMs: 30_000 }).catch(() => {});
    }
    if (imageTag && !keepImage) {
      await execCmd('docker', ['rmi', '-f', imageTag], { timeoutMs: 60_000 }).catch(() => {});
    }
    if (pluginDir) {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
    result.elapsedMs = Date.now() - gateStartedAt;
    result.dockerResources = dockerResourcesSnapshot();
    unregisterGateResource(suffix);
  }
}

/**
 * Wrapper around official `python -m harness run --repo ... --stage N --mode isolated`.
 */
export async function runOfficialHarnessGate({
  harnessRoot,
  pythonBin = 'python3',
  track,
  resultDir,
  stage,
  outDir,
  healthTimeoutSec = DEFAULT_HEALTH_TIMEOUT_SEC,
  timeoutSec = DEFAULT_OFFICIAL_TIMEOUT_SEC,
}) {
  const absHarness = path.resolve(harnessRoot);
  const absResult = path.resolve(resultDir);
  const absOut = path.resolve(outDir);

  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  let proc;
  let timedOut = false;
  let spawnErr = null;
  try {
    proc = await execCmd(
      pythonBin,
      [
        '-m', 'harness', 'run',
        '--track', track,
        '--repo', absResult,
        '--stage', String(stage),
        '--mode', 'isolated',
        '--health-timeout', String(healthTimeoutSec),
        '--out', absOut,
      ],
      { cwd: absHarness, timeoutMs: Math.max(1000, Math.round(timeoutSec * 1000)) },
    );
  } catch (err) {
    timedOut = Boolean(err.timedOut);
    spawnErr = err;
    proc = {
      exitCode: timedOut ? 124 : (typeof err.code === 'number' ? err.code : 1),
      stdout: err.stdout || '',
      stderr: [err.stderr || '', err.message].filter(Boolean).join('\n'),
    };
  }

  const reportPath = path.join(absOut, 'report.json');
  let report = null;
  if (fs.existsSync(reportPath)) {
    try {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    } catch {
      report = null;
    }
  }

  const startupLogPath = path.join(absOut, 'startup.log');
  const startupLog = fs.existsSync(startupLogPath)
    ? fs.readFileSync(startupLogPath, 'utf8')
    : '';

  const logsByStage = {};
  if (fs.existsSync(absOut)) {
    for (const file of fs.readdirSync(absOut)) {
      const m = /^stage-(\d+)\.log$/.exec(file);
      if (m) {
        logsByStage[m[1]] = fs.readFileSync(path.join(absOut, file), 'utf8');
      }
    }
  }

  const reportState = report?.state ?? null;
  const hasChecks = Boolean(report?.checks && Object.keys(report.checks).length > 0);
  const ok = !timedOut
    && proc.exitCode === 0
    && report !== null
    && String(report.claimed_stage) === String(stage)
    && !report.overshoot;

  let resultCode = GATE_RESULT_CODES.PASS;
  let failurePhase = null;
  if (timedOut) {
    resultCode = GATE_RESULT_CODES.TIMEOUT;
    failurePhase = 'official_harness_timeout';
  } else if (!ok) {
    const diagnosticText = [startupLog, proc.stderr, proc.stdout].filter(Boolean).join('\n');
    const infraText = `${diagnosticText}`;
    if (
      isDockerInfrastructureError(spawnErr)
      || isDockerInfrastructureError(infraText)
      || /\bdocker info gave no cpu count\b/i.test(infraText)
      || /\bcould not create network\b/i.test(infraText)
      || /\bno module named ['"]?harness/i.test(infraText)
    ) {
      resultCode = GATE_RESULT_CODES.INFRASTRUCTURE_ERROR;
      failurePhase = 'official_harness_infra';
    } else if (reportState === 'error' && !hasChecks) {
      if (/\b(?:docker build failed|no dockerfile at|failed to solve)\b/i.test(diagnosticText)) {
        resultCode = GATE_RESULT_CODES.BUILD_FAILURE;
        failurePhase = 'official_harness_build';
      } else if (/\b(?:container exited before becoming healthy|did not serve 200 .*\/health)\b/i.test(diagnosticText)) {
        resultCode = GATE_RESULT_CODES.HEALTH_FAILURE;
        failurePhase = 'official_harness_health';
      } else {
        resultCode = GATE_RESULT_CODES.INFRASTRUCTURE_ERROR;
        failurePhase = 'official_harness_infra';
      }
    } else {
      resultCode = GATE_RESULT_CODES.TEST_FAILURE;
      failurePhase = 'official_harness';
    }
  }

  return {
    ok,
    timedOut,
    resultCode,
    failurePhase,
    reportState,
    exitCode: proc.exitCode,
    claimedStage: report?.claimed_stage ?? null,
    overshoot: report?.overshoot ?? null,
    results: report?.results ?? {},
    checks: report?.checks ?? {},
    logsByStage,
    startupLog,
    reportPath,
    stdout: proc.stdout,
    stderr: proc.stderr,
  };
}
