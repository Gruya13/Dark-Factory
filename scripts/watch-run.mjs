#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { evaluateRun, loadSeatHomeDefaults } from './lib/quota.mjs';

function parseArgs(argv) {
  const args = {
    runRoot: '',
    intervalMs: 30000,
    idleMin: 10,
    agyDir: '',
    notify: true,
    once: false,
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
      case '--interval-ms': args.intervalMs = Number(next()); break;
      case '--idle-min': args.idleMin = Number(next()); break;
      case '--agy-gemini-dir': args.agyDir = path.resolve(next()); break;
      case '--no-notify': args.notify = false; break;
      case '--once': args.once = true; break;
      case '-h': case '--help':
        console.log('Usage: node scripts/watch-run.mjs --run-root DIR [--agy-gemini-dir DIR]');
        console.log('       [--interval-ms N] [--idle-min N] [--no-notify] [--once]');
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!args.runRoot) throw new Error('--run-root is required');
  return args;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function notify(summary) {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
  try {
    spawnSync('notify-send', ['Dark Factory', summary], { timeout: 5000 });
  } catch {
    // Notification is best-effort; never let it stop monitoring.
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const seatDefaults = loadSeatHomeDefaults(args.runRoot);
  const agyDir = args.agyDir || seatDefaults.agyDir || path.join(os.homedir(), '.gemini-df-builder');
  const scratch = path.join(args.runRoot, 'scratch');
  const stateFile = path.join(scratch, 'watch-state.json');
  const eventsFile = path.join(scratch, 'watch-events.jsonl');
  fs.mkdirSync(scratch, { recursive: true });
  const state = readJson(stateFile, { quotaKey: null, stallKey: null, startedAt: new Date().toISOString() });

  const emit = (event) => {
    fs.appendFileSync(eventsFile, `${JSON.stringify(event)}\n`);
    const summary = event.type === 'quota'
      ? `Gemini/Antigravity quota (${event.resetText || 'unknown reset'})`
      : `No progress for ${event.idleMinutes} min (last: ${event.lastEventType || 'none'})`;
    console.log(`[watch ${event.at}] ${summary}`);
    // Never send a room message. The official run treats any seat message from
    // outside the band as human steering; this monitor only alerts the operator.
    if (args.notify) notify(summary);
  };

  const tick = () => {
    const now = new Date();
    const result = evaluateRun({
      runRoot: args.runRoot,
      agyGeminiDir: agyDir,
      now,
      idleMinutes: args.idleMin,
    });

    const quotaKey = result.quotaActive
      ? `quota:${result.quota?.resetAt || result.quota?.at || 'unknown'}`
      : null;
    if (quotaKey) {
      if (state.quotaKey !== quotaKey) {
        emit({
          type: 'quota',
          at: now.toISOString(),
          seat: 'builder',
          source: 'antigravity-acp-log',
          resetAt: result.quota.resetAt,
          resetText: result.quota.resetText,
          logPath: result.quota.logPath,
        });
        state.quotaKey = quotaKey;
      }
    } else {
      state.quotaKey = null;
    }

    const progressKey = result.lastProgressAt || 'none';
    const stallKey = result.stall ? `stall:${progressKey}` : null;
    if (stallKey) {
      if (state.stallKey !== stallKey) {
        emit({
          type: 'stall',
          at: now.toISOString(),
          seat: 'room',
          idleMinutes: result.idleMinutes,
          lastProgressAt: result.lastProgressAt,
          lastEventAt: result.lastEventAt,
          lastLlmAt: result.lastLlmAt,
          lastEventType: result.lastEventType,
          lastEventState: result.lastEventState,
        });
        state.stallKey = stallKey;
      }
    } else {
      state.stallKey = null;
    }

    state.lastEvaluation = {
      checkedAt: result.checkedAt,
      quotaActive: result.quotaActive,
      stall: result.stall,
      idleMinutes: result.idleMinutes,
      lastProgressAt: result.lastProgressAt,
      lastEventType: result.lastEventType,
      lastEventState: result.lastEventState,
      quotaResetAt: result.quota?.resetAt || null,
    };
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  };

  tick();
  if (args.once) return;
  console.log(`watch-run: monitoring ${args.runRoot} (idle=${args.idleMin}m, interval=${args.intervalMs}ms, agy=${agyDir})`);
  const timer = setInterval(() => {
    try {
      tick();
    } catch (error) {
      console.error(`watch-run: ${error.message}`);
    }
  }, args.intervalMs);
  const shutdown = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

try {
  main();
} catch (error) {
  console.error(`WATCH_RUN_ERROR: ${error.message}`);
  process.exitCode = 2;
}
