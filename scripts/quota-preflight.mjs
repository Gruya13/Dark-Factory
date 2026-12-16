#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  agyLooksFresh,
  homeLooksFresh,
  loadSeatHomeDefaults,
  readAcpQuota,
} from './lib/quota.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const args = {
    runRoot: '',
    agyDir: '',
    codexHome: '',
    chatgptHome: '',
    upstreams: path.join(ROOT, 'factory', 'upstreams.json'),
    proxyUrl: 'http://127.0.0.1:8080/v1',
    models: [],
    out: '',
    json: false,
    skipProxy: false,
    requireFreshHomes: false,
    now: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };
    switch (arg) {
      case '--run-root': args.runRoot = path.resolve(next()); break;
      case '--agy-gemini-dir': args.agyDir = path.resolve(next()); break;
      case '--codex-home': args.codexHome = path.resolve(next()); break;
      case '--chatgpt-codex-home': args.chatgptHome = path.resolve(next()); break;
      case '--upstreams': args.upstreams = path.resolve(next()); break;
      case '--proxy-url': args.proxyUrl = next(); break;
      case '--model-a': args.models.push({ name: 'model-a', model: next() }); break;
      case '--model-b': args.models.push({ name: 'model-b', model: next() }); break;
      case '--model': args.models.push({ name: 'model', model: next() }); break;
      case '--out': args.out = path.resolve(next()); break;
      case '--json': args.json = true; break;
      case '--skip-proxy': args.skipProxy = true; break;
      case '--require-fresh-homes': args.requireFreshHomes = true; break;
      case '--now': args.now = new Date(next()); break;
      case '-h': case '--help':
        console.log('Usage: node scripts/quota-preflight.mjs [--run-root DIR] [--agy-gemini-dir DIR]');
        console.log('       [--codex-home DIR] [--chatgpt-codex-home DIR] [--upstreams FILE]');
        console.log('       [--proxy-url URL] [--model-a MODEL] [--model-b MODEL] [--model MODEL]');
        console.log('       [--require-fresh-homes] [--skip-proxy] [--out FILE] [--json] [--now ISO]');
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function add(checks, name, status, detail) {
  checks.push({ name, status, detail });
}

async function checkUpstreams(args, checks) {
  if (!fs.existsSync(args.upstreams)) {
    add(checks, 'upstreams', 'fail', `not found: ${args.upstreams}`);
    return;
  }
  let config;
  try {
    config = JSON.parse(fs.readFileSync(args.upstreams, 'utf8'));
  } catch (error) {
    add(checks, 'upstreams', 'fail', `invalid JSON: ${error.message}`);
    return;
  }
  const models = config?.models || {};
  const baseModels = args.models.length > 0
    ? args.models
    : [{ name: 'default', model: '*' }];
  for (const { name, model } of baseModels) {
    const route = models[model] || (model === '*' ? models['*'] : null);
    if (!route?.primary) {
      add(checks, `model:${model}`, 'fail', `${name} is not configured in ${args.upstreams}`);
      continue;
    }
    const primary = route.primary;
    const maxTokens = Number(primary.maxTokens || 0);
    const maxContext = Number(primary.maxContextTokens || 0);
    if (maxTokens && maxTokens < 16384) {
      add(checks, `model:${model}`, 'warn',
        `maxTokens=${maxTokens}; run 8 stalled at max_tokens=8192. Prefer >= 16384.`);
    } else if (!maxTokens) {
      add(checks, `model:${model}`, 'warn', 'maxTokens is not set; upstream default may truncate.');
    } else if (maxContext && maxContext < 32000) {
      add(checks, `model:${model}`, 'warn',
        `maxContextTokens=${maxContext}; long runs may compact early.`);
    } else {
      add(checks, `model:${model}`, 'ok',
        `model=${primary.model || model}, maxTokens=${maxTokens || 'unset'}, maxContextTokens=${maxContext || 'unset'}`);
    }
    if (!route.fallback) {
      add(checks, `model:${model}:fallback`, 'warn',
        'no fallback block configured; a provider 429 stops this route');
    }
  }
}

async function checkProxy(args, checks) {
  if (args.skipProxy) {
    add(checks, 'proxy', 'skip', '--skip-proxy');
    return;
  }
  const healthUrl = `${String(args.proxyUrl).replace(/\/v1\/?$/, '')}/health`;
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) {
      add(checks, 'proxy', 'fail', `${healthUrl} answered ${response.status}`);
      return;
    }
    const body = await response.json();
    add(checks, 'proxy', 'ok', `healthy${body.usageLogPath ? ` usageLogPath=${body.usageLogPath}` : ''}`);
  } catch (error) {
    add(checks, 'proxy', 'fail', `${healthUrl}: ${error.message}`);
  }
}

function checkQuota(args, checks, now) {
  // Quota is account-scoped, not home-scoped. A fresh per-run home has no ACP
  // log yet, so also consult the default home that holds the last practice log.
  const dirs = [...new Set([
    args.agyDir,
    path.join(os.homedir(), '.gemini-df-builder'),
  ].filter(Boolean))];
  const quotas = dirs.map((dir) => ({ dir, quota: readAcpQuota(dir, now) }))
    .filter((entry) => entry.quota?.logPath);
  if (quotas.length === 0) {
    add(checks, 'quota', 'warn', `no ACP log found under ${dirs.join(' or ')}`);
    return;
  }
  const active = quotas.find((entry) => entry.quota.active);
  const chosen = active
    || quotas.sort((a, b) => String(b.quota.at || '').localeCompare(String(a.quota.at || '')))[0];
  const { quota, dir } = chosen;
  if (quota.active) {
    add(checks, 'quota', 'fail',
      `Antigravity/Gemini quota active until ${quota.resetAt || 'unknown'} (${quota.resetText || 'no reset hint'}); log=${quota.logPath}`);
  } else if (quota.at) {
    add(checks, 'quota', 'ok',
      `last quota reset passed at ${quota.resetAt || 'unknown'} (${quota.resetText || 'no reset hint'}); log=${quota.logPath}`);
  } else {
    add(checks, 'quota', 'ok', `no quota line in latest ACP log (${quota.logPath})`);
  }
  if (dir !== args.agyDir) {
    add(checks, 'quota:fallback', 'ok', `quota reference read from previous home ${dir}`);
  }
}

function checkFreshHomes(args, checks) {
  if (!args.requireFreshHomes) {
    add(checks, 'fresh-homes', 'skip', 'not required');
    return;
  }
  if (args.codexHome) {
    add(checks, 'codex-home', homeLooksFresh(args.codexHome) ? 'ok' : 'fail',
      `${args.codexHome}${homeLooksFresh(args.codexHome) ? '' : ' contains sessions/memory/skills from earlier runs'}`);
  } else {
    add(checks, 'codex-home', 'fail', 'no --codex-home (or seat-homes.env) supplied');
  }
  if (args.chatgptHome) {
    add(checks, 'chatgpt-codex-home', homeLooksFresh(args.chatgptHome) ? 'ok' : 'fail',
      `${args.chatgptHome}${homeLooksFresh(args.chatgptHome) ? '' : ' contains sessions/memory from earlier runs'}`);
  } else {
    add(checks, 'chatgpt-codex-home', 'fail', 'no --chatgpt-codex-home supplied');
  }
  add(checks, 'agy-gemini-dir', agyLooksFresh(args.agyDir) ? 'ok' : 'fail',
    `${args.agyDir}${agyLooksFresh(args.agyDir) ? '' : ' contains Antigravity conversations from earlier runs'}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const now = args.now || new Date();
  const seatDefaults = args.runRoot ? loadSeatHomeDefaults(args.runRoot) : {};
  args.agyDir = args.agyDir || seatDefaults.agyDir || path.join(os.homedir(), '.gemini-df-builder');
  args.codexHome = args.codexHome || seatDefaults.codexHome || '';
  args.chatgptHome = args.chatgptHome || seatDefaults.chatgptHome || '';

  const checks = [];
  await checkUpstreams(args, checks);
  await checkProxy(args, checks);
  checkQuota(args, checks, now);
  checkFreshHomes(args, checks);

  const failures = checks.filter((c) => c.status === 'fail');
  const warnings = checks.filter((c) => c.status === 'warn');
  const report = {
    schema: 1,
    checkedAt: now.toISOString(),
    runRoot: args.runRoot || null,
    upstreams: args.upstreams,
    proxyUrl: args.proxyUrl,
    agyGeminiDir: args.agyDir,
    codexHome: args.codexHome || null,
    chatgptCodexHome: args.chatgptHome || null,
    ok: failures.length === 0,
    checks,
    failures: failures.length,
    warnings: warnings.length,
  };

  const out = args.out || (args.runRoot ? path.join(args.runRoot, 'scratch', 'quota-preflight.json') : '');
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const check of checks) {
      const icon = check.status === 'ok' ? 'OK' : check.status === 'warn' ? 'WARN' : check.status === 'skip' ? 'SKIP' : 'FAIL';
      console.log(`[${icon}] ${check.name}: ${check.detail}`);
    }
    console.log(`QUOTA_PREFLIGHT_${report.ok ? 'OK' : 'FAILED'} failures=${report.failures} warnings=${report.warnings}${out ? ` out=${out}` : ''}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

main().catch((error) => {
  console.error(`QUOTA_PREFLIGHT_ERROR: ${error.message}`);
  process.exitCode = 2;
});
