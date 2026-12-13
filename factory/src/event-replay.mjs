#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { eventsLogPath, replayEventLog } from './event-log.mjs';

function parseArgs(argv) {
  const opts = {
    runRoot: '',
    eventsPath: '',
    strict: false,
    json: false,
    compareState: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--run-root' && i + 1 < argv.length) {
      opts.runRoot = argv[++i];
    } else if (a === '--events' && i + 1 < argv.length) {
      opts.eventsPath = argv[++i];
    } else if (a === '--strict') {
      opts.strict = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--compare-state') {
      opts.compareState = true;
    } else if (a === '-h' || a === '--help') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

export function compareReplayedWithPersistedStates(scratchDir, replayedStages) {
  const mismatches = [];
  for (let stage = 1; stage <= 8; stage += 1) {
    const stateFile = path.join(path.resolve(scratchDir), `stage-${stage}-state.json`);
    const replayed = replayedStages[String(stage)] || null;
    if (!fs.existsSync(stateFile)) {
      if (replayed) {
        mismatches.push(`stage-${stage}: replayed state exists (${replayed.current_state}) but ${stateFile} is missing`);
      }
      continue;
    }
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!replayed) {
      mismatches.push(`stage-${stage}: persisted state exists (${persisted.current_state}) but replay produced none`);
      continue;
    }
    const fields = ['current_state', 'spec_sha256', 'candidate_commit_sha', 'spec_tests_sha256', 'failure_count', 'timeout_count', 'recovery_count'];
    for (const f of fields) {
      if ((persisted[f] ?? null) !== (replayed[f] ?? null)) {
        mismatches.push(`stage-${stage}.${f}: persisted=${JSON.stringify(persisted[f])} vs replayed=${JSON.stringify(replayed[f])}`);
      }
    }
  }
  return mismatches;
}

export function runReplayCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(
      'Usage: event-replay.mjs (--run-root <dir> | --events <path>) [--strict] [--compare-state] [--json]\n',
    );
    return 0;
  }
  const resolvedEvents = opts.eventsPath
    ? path.resolve(opts.eventsPath)
    : opts.runRoot
      ? eventsLogPath(path.join(path.resolve(opts.runRoot), 'scratch'))
      : '';
  if (!resolvedEvents) {
    throw new Error('Either --run-root <dir> or --events <path> is required');
  }

  const res = replayEventLog({ eventsPath: resolvedEvents, strict: opts.strict });
  let stateMismatches = [];
  if (opts.compareState && opts.runRoot) {
    stateMismatches = compareReplayedWithPersistedStates(
      path.join(path.resolve(opts.runRoot), 'scratch'),
      res.stages,
    );
  }
  const exitOk = res.ok && stateMismatches.length === 0;
  const output = { ...res, stateMismatches, ok: exitOk };

  if (opts.json) {
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } else {
    process.stdout.write(`Run ID: ${res.runId || '(unknown)'}\n`);
    process.stdout.write(`Events: ${res.eventsProcessed} | Corrupted: ${res.corruptedLines.length} | Duplicates: ${res.duplicateEvents.length}\n`);
    process.stdout.write(`Sealed stages: ${res.metrics.sealedStages} | Total duration ms: ${res.metrics.totalDurationMs}\n`);
    for (const key of Object.keys(res.stages).sort((a, b) => Number(a) - Number(b))) {
      const st = res.stages[key];
      process.stdout.write(
        `  Stage ${key}: state=${st.current_state} commit=${(st.candidate_commit_sha || '-').slice(0, 12)} tests=${(st.spec_tests_sha256 || '-').slice(0, 12)} failures=${st.failure_count} timeouts=${st.timeout_count} recoveries=${st.successful_recovery_count}/${st.recovery_count}\n`,
      );
    }
    if (res.errors.length > 0) {
      process.stdout.write(`Replay errors:\n  - ${res.errors.join('\n  - ')}\n`);
    }
    if (stateMismatches.length > 0) {
      process.stdout.write(`State mismatches:\n  - ${stateMismatches.join('\n  - ')}\n`);
    }
  }
  return exitOk ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const code = runReplayCli(process.argv.slice(2));
    process.exit(code);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }
}
