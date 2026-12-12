import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CPUS = '2';
export const DEFAULT_MEMORY = '3g';
export const DEFAULT_PORT = 8080;
export const DEFAULT_HEALTH_TIMEOUT_SEC = 60;
export const DEFAULT_BUILD_TIMEOUT_SEC = 1800;
export const DEFAULT_SUITE_TIMEOUT_SEC = 600;
export const DEFAULT_RUNNER_IMAGE = 'df-harness-runner';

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

function execCmd(command, args, { cwd, timeoutMs = 120_000, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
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

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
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

/**
 * Build a stage Docker image (`--network=none` by default per official Dark Factory hackathon offline build rule).
 */
export async function buildStageImage(
  stageDir,
  { tag, noCache = false, pull = false, offlineBuild = true, timeoutSec = DEFAULT_BUILD_TIMEOUT_SEC } = {},
) {
  const absDir = path.resolve(stageDir);
  const imageTag = tag || `df-stage/${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const args = ['build', '-t', imageTag];
  if (offlineBuild) args.push('--network=none');
  if (noCache) args.push('--no-cache');
  if (pull) args.push('--pull');
  args.push('-f', path.join(absDir, 'Dockerfile'), absDir);

  const startedAt = Date.now();
  const proc = await execCmd('docker', args, { timeoutMs: timeoutSec * 1000 });
  const durationMs = Date.now() - startedAt;

  if (proc.exitCode !== 0) {
    const err = new Error(`docker build failed (exit ${proc.exitCode}):\n${proc.stdout}\n${proc.stderr}`);
    err.stdout = proc.stdout;
    err.stderr = proc.stderr;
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
    'import os',
    'import pytest',
    '',
    'def pytest_addoption(parser):',
    '    try:',
    '        parser.addoption("--base-url", default=os.environ.get("BASE_URL", ""))',
    '    except ValueError:',
    '        pass',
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
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'df_gate_plugin.py'), pluginCode, 'utf8');
  return dir;
}

/**
 * Run Stage N build + offline --internal container + /health + cumulative 1..N pytest suites.
 */
export async function runIsolatedServiceGate({
  stageDir,
  stage,
  checksRootDir,
  runnerImage = DEFAULT_RUNNER_IMAGE,
  cpus = DEFAULT_CPUS,
  memory = DEFAULT_MEMORY,
  port = DEFAULT_PORT,
  healthTimeoutSec = DEFAULT_HEALTH_TIMEOUT_SEC,
  suiteTimeoutSec = DEFAULT_SUITE_TIMEOUT_SEC,
  noCache = false,
  pull = false,
  keepImage = false,
  env = {},
  verifyNoInternet = true,
}) {
  if (!Number.isInteger(stage) || stage < 1 || stage > 4) {
    throw new Error(`Invalid stage ${String(stage)}: expected integer 1..4`);
  }

  const prereq = checkStageDockerPrerequisites(stageDir);
  if (!prereq.ok) {
    return {
      ok: false,
      stage,
      baseUrl: null,
      healthReadyMs: null,
      networkIsolated: false,
      suites: [],
      containerLogs: '',
      failurePhase: 'prerequisites',
      error: prereq.problems.join('; '),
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

  const gateEntry = {
    containerName: null,
    runnerNames: new Set(),
    probeNames: new Set(),
    networkName: null,
    imageTag: plannedImageTag,
    keepImage,
  };
  registerGateResource(suffix, gateEntry);

  const result = {
    ok: false,
    stage,
    baseUrl,
    healthReadyMs: null,
    networkIsolated: false,
    suites: [],
    containerLogs: '',
    failurePhase: null,
    error: null,
  };

  try {
    try {
      const built = await buildStageImage(stageDir, { tag: plannedImageTag, noCache, pull });
      imageTag = built.imageTag;
    } catch (err) {
      result.failurePhase = 'build';
      result.error = err.message;
      return result;
    }

    const netProc = await execCmd('docker', ['network', 'create', '--internal', networkName], { timeoutMs: 30_000 });
    if (netProc.exitCode !== 0) {
      result.failurePhase = 'network';
      result.error = `Failed to create internal network ${networkName}: ${netProc.stderr}`;
      return result;
    }
    networkCreated = true;
    gateEntry.networkName = networkName;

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
    const runProc = await execCmd('docker', runArgs, { timeoutMs: 60_000 });
    if (runProc.exitCode !== 0) {
      result.failurePhase = 'start';
      result.error = `docker run failed: ${runProc.stderr}`;
      return result;
    }
    containerCreated = true;

    try {
      result.healthReadyMs = await waitHealthyInsideNetwork({
        baseUrl,
        networkName,
        containerName,
        runnerImage,
        healthTimeoutSec,
        suffix,
        gateEntry,
      });
    } catch (err) {
      result.failurePhase = 'health';
      result.error = err.message;
      return result;
    }

    if (verifyNoInternet) {
      result.networkIsolated = await probeOutboundBlocked({ networkName, runnerImage, suffix, gateEntry });
      if (!result.networkIsolated) {
        result.failurePhase = 'network';
        result.error = 'Internal Docker network allowed outbound connection unexpectedly';
        return result;
      }
    }

    pluginDir = writeHelperPytestPlugin();
    for (let k = 1; k <= stage; k += 1) {
      const suiteDir = resolveStageCheckDir(checksRootDir, k);
      if (!suiteDir) continue;
      const t0 = Date.now();
      const runnerName = `df-run-${suffix}-s${k}`;
      gateEntry.runnerNames.add(runnerName);
      let proc;
      try {
        proc = await execCmd(
          'docker',
          [
            'run', '--rm',
            '--name', runnerName,
            '--label', 'df.gate=1',
            '--label', `df.gate.suffix=${suffix}`,
            '--network', networkName,
            '-v', `${suiteDir}:/tests:ro`,
            '-v', `${pluginDir}:/df_plugin:ro`,
            '-e', 'PYTHONPATH=/df_plugin',
            '-e', `BASE_URL=${baseUrl}`,
            '-e', 'PYTHONDONTWRITEBYTECODE=1',
            '-e', 'PYTEST_DISABLE_PLUGIN_AUTOLOAD=1',
            '-e', 'COLUMNS=200',
            '-w', '/tests',
            runnerImage,
            'python', '-m', 'pytest', '-p', 'df_gate_plugin', '-q', '--base-url', baseUrl, '.',
          ],
          { timeoutMs: suiteTimeoutSec * 1000 },
        );
      } catch (err) {
        proc = {
          exitCode: err.timedOut ? 124 : 1,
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
        passed: proc.exitCode === 0,
      };
      result.suites.push(suiteRes);
      if (!suiteRes.passed && !result.failurePhase) {
        result.failurePhase = 'suites';
        result.error = `Cumulative suite stage-${k} failed with exit code ${proc.exitCode}`;
      }
    }

    result.ok = result.failurePhase === null;
    return result;
  } finally {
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
  timeoutSec = 1200,
}) {
  const absHarness = path.resolve(harnessRoot);
  const absResult = path.resolve(resultDir);
  const absOut = path.resolve(outDir);

  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const proc = await execCmd(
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
    { cwd: absHarness, timeoutMs: timeoutSec * 1000 },
  );

  const reportPath = path.join(absOut, 'report.json');
  let report = null;
  if (fs.existsSync(reportPath)) {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  }

  const logsByStage = {};
  if (fs.existsSync(absOut)) {
    for (const file of fs.readdirSync(absOut)) {
      const m = /^stage-(\d+)\.log$/.exec(file);
      if (m) {
        logsByStage[m[1]] = fs.readFileSync(path.join(absOut, file), 'utf8');
      }
    }
  }

  const ok = proc.exitCode === 0
    && report !== null
    && report.claimed_stage === String(stage)
    && !report.overshoot;

  return {
    ok,
    exitCode: proc.exitCode,
    claimedStage: report?.claimed_stage ?? null,
    overshoot: report?.overshoot ?? null,
    results: report?.results ?? {},
    checks: report?.checks ?? {},
    logsByStage,
    reportPath,
    stdout: proc.stdout,
    stderr: proc.stderr,
  };
}
