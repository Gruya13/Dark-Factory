#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { eventsLogPath, readEventLog } from './event-log.mjs';

function formatMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m${rem}s`;
}

function safeDiffMs(startIso, endMsOrIso) {
  if (!startIso) return null;
  const start = Date.parse(startIso);
  const end = typeof endMsOrIso === 'number' ? endMsOrIso : Date.parse(endMsOrIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

/**
 * Collect a read-only terminal dashboard snapshot from local scratch state and events.jsonl.
 * Never makes network, BAND, LLM, Docker, or Git mutations.
 */
export function collectDashboardSnapshot(runRoot, { nowMs = Date.now(), eventsLimit = 10 } = {}) {
  const absRoot = path.resolve(runRoot);
  const scratchDir = path.join(absRoot, 'scratch');
  const stages = [];
  let minPreparedAt = null;
  let maxUpdatedAt = null;

  for (let stage = 1; stage <= 4; stage += 1) {
    const p = path.join(scratchDir, `stage-${stage}-state.json`);
    if (!fs.existsSync(p)) continue;
    let st;
    try {
      st = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      continue;
    }
    const preparedAt = st.timestamps?.prepared_at || st.registered_at || null;
    const endAt = st.timestamps?.sealed_at || st.timestamps?.updated_at || null;
    if (preparedAt && (!minPreparedAt || preparedAt < minPreparedAt)) minPreparedAt = preparedAt;
    if (endAt && (!maxUpdatedAt || endAt > maxUpdatedAt)) maxUpdatedAt = endAt;

    const hasCandidate = Boolean(st.candidate_commit_sha);
    const hasTests = Boolean(st.spec_tests_sha256);
    const stateName = st.current_state || (st.sealed ? 'SEALED' : 'LEGACY');

    let waitingOn = 'none';
    if (stateName === 'PREPARED' || stateName === 'COLLECTING') {
      if (!hasCandidate && !hasTests) waitingOn = 'Builder commit & Spec-Auditor tests';
      else if (!hasCandidate) waitingOn = 'Builder commit';
      else if (!hasTests) waitingOn = 'Spec-Auditor tests';
    } else if (stateName === 'READY') {
      waitingOn = 'Verifier dfmcp_verify';
    } else if (stateName === 'NEEDS_FIX') {
      waitingOn = 'Builder fix / Spec-Auditor test refinement';
    } else if (stateName === 'RECOVERY') {
      waitingOn = 'Recovery reconciliation / retry';
    } else if (stateName === 'VERIFIED') {
      waitingOn = 'Verifier dfmcp_seal';
    } else if (stateName === 'VERIFYING') {
      waitingOn = 'Verification running';
    } else if (stateName === 'SEALING') {
      waitingOn = 'Git merge & immutable tag';
    }

    const active = st.active_verification || null;
    const elapsedMs = stateName === 'SEALED'
      ? safeDiffMs(preparedAt, st.timestamps?.sealed_at || endAt)
      : safeDiffMs(preparedAt, nowMs);

    stages.push({
      stage,
      current_state: stateName,
      revision: st.revision || 1,
      candidate_ready: hasCandidate,
      tests_ready: hasTests,
      waiting_on: waitingOn,
      candidate_commit_sha: st.candidate_commit_sha || null,
      spec_tests_sha256: st.spec_tests_sha256 || null,
      sealed_tag: st.sealed?.tag || null,
      elapsed_ms: elapsedMs,
      failures: st.failure_count || 0,
      timeouts: st.timeout_count || 0,
      infra_errors: st.infrastructure_error_count || 0,
      recoveries: st.successful_recovery_count || 0,
      recovery_attempts: st.recovery_count || 0,
      invalidated_proofs: st.invalidated_proofs_count || 0,
      active_verification: active
        ? {
          attempt_id: active.attempt_id,
          phase: active.phase || 'running',
          current_suite: active.current_suite ?? null,
          current_test: active.current_test ?? null,
          elapsed_ms: active.elapsed_ms ?? safeDiffMs(active.started_at, nowMs),
          remaining_budget_ms: active.remaining_budget_ms ?? null,
          stale: Boolean(active.stale),
        }
        : null,
    });
  }

  const evRes = readEventLog(eventsLogPath(scratchDir));
  const recentEvents = evRes.events.slice(-Math.max(1, eventsLimit)).map((ev) => ({
    seq: ev.seq,
    timestamp: ev.timestamp,
    stage: ev.stage,
    role: ev.acting_role,
    type: ev.event_type,
    new_state: ev.new_state,
    result_code: ev.result_code,
    duration_ms: ev.duration_ms,
  }));

  const anyOpen = stages.some((s) => s.current_state !== 'SEALED');
  const totalElapsedMs = minPreparedAt
    ? safeDiffMs(minPreparedAt, anyOpen ? nowMs : (maxUpdatedAt || nowMs))
    : 0;

  return {
    run_id: path.basename(absRoot),
    run_root: absRoot,
    generated_at: new Date(nowMs).toISOString(),
    total_elapsed_ms: totalElapsedMs,
    sealed_count: stages.filter((s) => s.current_state === 'SEALED').length,
    events_total: evRes.events.length,
    corrupted_events: evRes.corruptedLines.length,
    stages,
    recent_events: recentEvents,
  };
}

export function formatDashboard(snapshot) {
  const lines = [];
  lines.push(`=== Dark Factory Dashboard :: ${snapshot.run_id} ===`);
  lines.push(
    `Elapsed: ${formatMs(snapshot.total_elapsed_ms)} | Sealed: ${snapshot.sealed_count}/${snapshot.stages.length} | Events: ${snapshot.events_total} (corrupted: ${snapshot.corrupted_events})`,
  );
  lines.push('');
  if (snapshot.stages.length === 0) {
    lines.push('No stage states initialized yet.');
  } else {
    for (const s of snapshot.stages) {
      lines.push(
        `Stage ${s.stage} [${s.current_state}] rev=${s.revision} elapsed=${formatMs(s.elapsed_ms)} | code=${s.candidate_ready ? (s.candidate_commit_sha || '').slice(0, 8) : '-'} tests=${s.tests_ready ? (s.spec_tests_sha256 || '').slice(0, 8) : '-'} | fail=${s.failures} timeout=${s.timeouts} infra=${s.infra_errors} rec=${s.recoveries}/${s.recovery_attempts} stale=${s.invalidated_proofs}`,
      );
      if (s.current_state === 'SEALED') {
        lines.push(`  sealed: ${s.sealed_tag || 'yes'}`);
      } else {
        lines.push(`  waiting: ${s.waiting_on}`);
      }
      if (s.active_verification) {
        const av = s.active_verification;
        lines.push(
          `  verify[${av.attempt_id}]: phase=${av.phase} suite=${av.current_suite ?? '-'} test=${av.current_test ?? '-'} elapsed=${formatMs(av.elapsed_ms)} rem=${formatMs(av.remaining_budget_ms)}${av.stale ? ' STALE' : ''}`,
        );
      }
    }
  }
  lines.push('');
  lines.push('Recent Events:');
  if (snapshot.recent_events.length === 0) {
    lines.push('  (none)');
  } else {
    for (const ev of snapshot.recent_events) {
      lines.push(
        `  #${ev.seq} ${ev.timestamp} [s${ev.stage ?? '-'}] ${ev.role}: ${ev.type}${ev.result_code ? ` (${ev.result_code})` : ''}${ev.new_state ? ` -> ${ev.new_state}` : ''}`,
      );
    }
  }
  return lines.join('\n') + '\n';
}

function parseArgs(argv) {
  const opts = {
    runRoot: '',
    watch: false,
    intervalMs: 1000,
    eventsLimit: 10,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--run-root' && i + 1 < argv.length) opts.runRoot = argv[++i];
    else if (a === '--watch') opts.watch = true;
    else if (a === '--interval-ms' && i + 1 < argv.length) opts.intervalMs = Math.max(200, Number(argv[++i]) || 1000);
    else if (a === '--events-limit' && i + 1 < argv.length) opts.eventsLimit = Math.max(1, Number(argv[++i]) || 10);
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('Usage: dashboard.mjs --run-root <dir> [--watch] [--interval-ms 1000] [--events-limit 10] [--json]\n');
    process.exit(0);
  }
  if (!opts.runRoot) {
    process.stderr.write('Error: --run-root <dir> is required\n');
    process.exit(2);
  }
  const renderOnce = () => {
    const snap = collectDashboardSnapshot(opts.runRoot, { eventsLimit: opts.eventsLimit });
    if (opts.watch && !opts.json && process.stdout.isTTY) {
      process.stdout.write('\x1Bc');
    }
    process.stdout.write(opts.json ? JSON.stringify(snap, null, 2) + '\n' : formatDashboard(snap));
  };
  renderOnce();
  if (opts.watch) {
    const timer = setInterval(renderOnce, opts.intervalMs);
    const stop = () => {
      clearInterval(timer);
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
}
