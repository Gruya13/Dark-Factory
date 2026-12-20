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
  return `${mins}m${String(rem).padStart(2, '0')}s`;
}

function formatClock(iso) {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(11, 19) || '--:--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function safeDiffMs(startIso, endMsOrIso) {
  if (!startIso) return null;
  const start = Date.parse(startIso);
  const end = typeof endMsOrIso === 'number' ? endMsOrIso : Date.parse(endMsOrIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function truncate(str, maxLen) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (maxLen <= 3 || s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

function makeStyle(useColor) {
  const wrap = (code) => (txt) => (useColor ? `\x1b[${code}m${txt}\x1b[0m` : String(txt));
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    blue: wrap('34'),
    magenta: wrap('35'),
    cyan: wrap('36'),
    white: wrap('97'),
    boldGreen: wrap('1;32'),
    boldYellow: wrap('1;33'),
    boldRed: wrap('1;31'),
    boldCyan: wrap('1;36'),
    boldMagenta: wrap('1;35'),
  };
}

/**
 * Collect a read-only terminal dashboard snapshot from local scratch state and events.jsonl.
 * Never makes network, BAND, LLM, Docker, or Git mutations.
 */
export function collectDashboardSnapshot(runRoot, { nowMs = Date.now(), eventsLimit = 10 } = {}) {
  const absRoot = path.resolve(runRoot);
  const scratchDir = path.join(absRoot, 'scratch');
  const evRes = readEventLog(eventsLogPath(scratchDir));
  const eventsByStage = new Map();
  for (const ev of evRes.events) {
    const key = Number(ev.stage) || 0;
    if (!eventsByStage.has(key)) eventsByStage.set(key, []);
    eventsByStage.get(key).push({
      seq: ev.seq,
      timestamp: ev.timestamp,
      stage: ev.stage,
      role: ev.acting_role,
      type: ev.event_type,
      previous_state: ev.previous_state || null,
      new_state: ev.new_state || null,
      result_code: ev.result_code || null,
      duration_ms: ev.duration_ms ?? null,
      artifact_ids: ev.artifact_ids || {},
      details: ev.details || {},
    });
  }

  const stages = [];
  let minPreparedAt = null;
  let maxUpdatedAt = null;

  for (let stage = 1; stage <= 8; stage += 1) {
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
    const opt = st.optimization || null;

    let waitingOn = 'none';
    if (stateName === 'PREPARED' || stateName === 'COLLECTING') {
      if (!hasCandidate && !hasTests) waitingOn = 'Builder commit & Spec-Auditor tests';
      else if (!hasCandidate) waitingOn = 'Builder commit';
      else if (!hasTests) waitingOn = 'Spec-Auditor tests';
    } else if (stateName === 'READY') {
      waitingOn = 'Verifier dfmcp_verify';
    } else if (stateName === 'NEEDS_FIX') {
      waitingOn = opt?.status === 'NEEDS_FIX'
        ? 'Optimizer fix or baseline rollback'
        : 'Builder fix / Spec-Auditor test refinement';
    } else if (stateName === 'RECOVERY') {
      waitingOn = 'Recovery reconciliation / retry';
    } else if (stateName === 'VERIFIED') {
      waitingOn = opt?.status === 'PENDING'
        ? 'Optimizer challenger / proof gate'
        : 'Verifier dfmcp_seal';
    } else if (stateName === 'VERIFYING') {
      waitingOn = 'Verification running';
    } else if (stateName === 'SEALING') {
      waitingOn = 'Git merge & immutable tag';
    }

    const active = st.active_verification || null;
    const elapsedMs = stateName === 'SEALED'
      ? safeDiffMs(preparedAt, st.timestamps?.sealed_at || endAt)
      : safeDiffMs(preparedAt, nowMs);

    const stageEvents = eventsByStage.get(stage) || [];
    const verifyCount = stageEvents.filter((e) => e.type === 'VERIFICATION_COMPLETED').length;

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
      verify_count: verifyCount,
      failures: st.failure_count || 0,
      timeouts: st.timeout_count || 0,
      infra_errors: st.infrastructure_error_count || 0,
      recoveries: st.successful_recovery_count || 0,
      recovery_attempts: st.recovery_count || 0,
      invalidated_proofs: st.invalidated_proofs_count || 0,
      optimization: opt
        ? {
          status: opt.status || null,
          baseline_commit_sha: opt.baseline_commit_sha || null,
          candidate_commit_sha: opt.candidate_commit_sha || null,
          verify_attempts: opt.verify_attempts || 0,
          summary: opt.summary || null,
        }
        : null,
      events: stageEvents,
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

function summarizeEvent(ev, S, width) {
  const clock = formatClock(ev.timestamp);
  const roleMap = {
    coordinator: 'coord  ',
    builder: 'builder',
    'spec-auditor': 'auditor',
    verifier: 'verify ',
    optimizer: 'optim  ',
    system: 'system ',
  };
  const roleLabel = roleMap[ev.role] || String(ev.role || 'agent').padEnd(7).slice(0, 7);
  const a = ev.artifact_ids || {};
  const d = ev.details || {};

  let icon = '•';
  let desc = ev.type;
  let colorFn = (x) => x;

  switch (ev.type) {
    case 'STAGE_PREPARED':
      icon = '▸';
      desc = 'Prepared stage & locked spec';
      colorFn = S.cyan;
      break;
    case 'CANDIDATE_COMMITTED': {
      icon = ev.role === 'optimizer' ? '⚡' : '◆';
      const sha = (a.commit_sha || a.candidate_commit_sha || '').slice(0, 8);
      desc = ev.role === 'optimizer'
        ? `Optimizer candidate commit ${sha}`
        : `Builder commit ${sha}`;
      colorFn = ev.role === 'optimizer' ? S.magenta : S.white;
      break;
    }
    case 'TESTS_REGISTERED': {
      icon = '◈';
      const sha = (a.spec_tests_sha256 || '').slice(0, 8);
      desc = `Auditor locked blind test suite ${sha}`;
      colorFn = S.blue;
      break;
    }
    case 'VERIFICATION_STARTED':
      icon = '◎';
      desc = 'Offline Docker verification started';
      colorFn = S.dim;
      break;
    case 'VERIFICATION_COMPLETED': {
      const ok = ev.result_code === 'PASS';
      const dur = ev.duration_ms != null ? ` (${formatMs(ev.duration_ms)})` : '';
      icon = ok ? '✓' : '✗';
      desc = ok
        ? `Verify PASS${dur}`
        : `Verify FAILED: ${ev.result_code || 'ERR'}${dur}`;
      colorFn = ok ? S.green : S.boldRed;
      break;
    }
    case 'OPTIMIZATION_REQUESTED':
      icon = '⚡';
      desc = 'Baseline PASS -> handed off to Optimizer';
      colorFn = S.boldMagenta;
      break;
    case 'OPTIMIZATION_NEEDS_FIX':
      icon = '✗';
      desc = `Optimizer candidate rejected (${ev.result_code || 'FAIL'})`;
      colorFn = S.boldRed;
      break;
    case 'OPTIMIZATION_VERIFIED':
      icon = '★';
      desc = 'Optimizer candidate RE-VERIFIED (PASS)';
      colorFn = S.boldGreen;
      break;
    case 'OPTIMIZATION_SKIPPED':
      icon = '↷';
      desc = 'Optimizer kept strong baseline (SKIPPED)';
      colorFn = S.yellow;
      break;
    case 'OPTIMIZATION_ROLLED_BACK':
      icon = '↺';
      desc = 'Auto-rolled back to verified baseline';
      colorFn = S.yellow;
      break;
    case 'PROOF_INVALIDATED':
      icon = '↻';
      desc = `Prior proof invalidated (${d.reason || 'new artifact'})`;
      colorFn = S.dim;
      break;
    case 'SEALING_STARTED':
      icon = '▸';
      desc = 'Sealing to main & tagging green...';
      colorFn = S.dim;
      break;
    case 'STAGE_SEALED':
      icon = '✔';
      desc = `SEALED -> ${a.tag || `stage-${ev.stage}-green`}`;
      colorFn = S.boldGreen;
      break;
    default:
      desc = `${ev.type}${ev.result_code ? ` (${ev.result_code})` : ''}${ev.new_state ? ` -> ${ev.new_state}` : ''}`;
  }

  const prefix = `  ${S.dim(clock)} ${colorFn(icon)} ${S.dim(roleLabel)} `;
  const avail = Math.max(20, width - 22);
  return `${prefix}${colorFn(truncate(desc, avail))}`;
}

function stateBadge(stateName, optStatus, S) {
  if (stateName === 'SEALED') return S.boldGreen('[SEALED]');
  if (stateName === 'VERIFYING' || stateName === 'SEALING') return S.boldCyan(`[${stateName}]`);
  if (stateName === 'NEEDS_FIX' || stateName === 'RECOVERY') return S.boldRed(`[${stateName}]`);
  if (stateName === 'VERIFIED' && optStatus === 'PENDING') return S.boldMagenta('[OPTIMIZING]');
  if (stateName === 'VERIFIED') return S.green('[VERIFIED]');
  if (stateName === 'READY') return S.boldYellow('[READY]');
  return S.yellow(`[${stateName}]`);
}

export function formatDashboard(snapshot, opts = {}) {
  const useColor = opts.color ?? false;
  const cols = Math.max(72, Math.min(140, Number(opts.cols) || 96));
  const rows = Math.max(24, Number(opts.rows) || 54);
  const S = makeStyle(useColor);
  const rule = '═'.repeat(cols);
  const thin = '─'.repeat(cols);

  const lines = [];
  const totalStagesPlanned = Math.max(4, snapshot.stages.length);
  const totalVerifies = snapshot.stages.reduce((acc, s) => acc + (s.verify_count || 0), 0);
  const totalFails = snapshot.stages.reduce((acc, s) => acc + (s.failures || 0), 0);
  const optWins = snapshot.stages.filter((s) => s.optimization?.status === 'VERIFIED_IMPROVED').length;

  // Progress bar across planned stages
  const barCells = [];
  for (let i = 1; i <= totalStagesPlanned; i += 1) {
    const st = snapshot.stages.find((x) => x.stage === i);
    if (!st) barCells.push(S.dim(`S${i}:·`));
    else if (st.current_state === 'SEALED') barCells.push(S.boldGreen(`S${i}:✔`));
    else if (st.current_state === 'NEEDS_FIX') barCells.push(S.boldRed(`S${i}:✗`));
    else if (st.current_state === 'VERIFIED' && st.optimization?.status === 'PENDING') barCells.push(S.boldMagenta(`S${i}:⚡`));
    else barCells.push(S.boldCyan(`S${i}:▸`));
  }

  lines.push(S.boldCyan(rule));
  lines.push(S.bold(` DARK FACTORY DASHBOARD :: ${snapshot.run_id}`) + S.dim(`   [${formatClock(snapshot.generated_at)}]`));
  lines.push(
    ` Elapsed: ${S.bold(formatMs(snapshot.total_elapsed_ms))} | Sealed: ${S.boldGreen(`${snapshot.sealed_count}/${snapshot.stages.length}`)} | Events: ${snapshot.events_total} (corrupted: ${snapshot.corrupted_events}) | Verify: ${totalVerifies} (caught: ${totalFails}) | Opt: ${optWins}`,
  );
  lines.push(` Pipeline: [ ${barCells.join('  ')} ]   Seats: Coord · Builder · Auditor · Optimizer · Verifier`);
  lines.push(S.boldCyan(rule));

  if (snapshot.stages.length === 0) {
    lines.push('');
    lines.push(' No stage states initialized yet — waiting for Coordinator kickoff...');
    lines.push('');
    for (let i = 1; i <= 4; i += 1) {
      lines.push(S.dim(`── Stage ${i} [PENDING] ${'─'.repeat(Math.max(4, cols - 21))}`));
      lines.push(S.dim('  (awaiting Stage ' + i + ' preparation)'));
      lines.push('');
    }
    return lines.join('\n') + '\n';
  }

  // Budget event rows per stage so all stages fit cleanly in full terminal height
  const headerLines = 5;
  const perStageMetaLines = 3;
  const remainingRows = Math.max(8, rows - headerLines - snapshot.stages.length * perStageMetaLines - 2);
  const perStageEventBudget = Math.max(4, Math.floor(remainingRows / Math.max(1, snapshot.stages.length)));

  for (const s of snapshot.stages) {
    const optStatus = s.optimization?.status || null;
    const badgePlain = `Stage ${s.stage} [${s.current_state}]`;
    const badgeStyled = `${S.bold(`Stage ${s.stage}`)} ${stateBadge(s.current_state, optStatus, S)}`;
    const codeSha = s.candidate_ready ? (s.candidate_commit_sha || '').slice(0, 8) : '-';
    const testSha = s.tests_ready ? (s.spec_tests_sha256 || '').slice(0, 8) : '-';
    const optTag = optStatus ? ` | opt=${optStatus}` : '';
    const hdr = useColor
      ? `${badgeStyled}  elapsed=${formatMs(s.elapsed_ms)} | code=${codeSha} tests=${testSha} | fail=${s.failures}${optTag}`
      : `${badgePlain} rev=${s.revision} elapsed=${formatMs(s.elapsed_ms)} | code=${codeSha} tests=${testSha} | fail=${s.failures} timeout=${s.timeouts} infra=${s.infra_errors} rec=${s.recoveries}/${s.recovery_attempts} stale=${s.invalidated_proofs}${optTag}`;

    lines.push(S.dim(thin));
    lines.push(hdr);

    if (s.current_state === 'SEALED') {
      const baseSha = s.optimization?.baseline_commit_sha?.slice(0, 8);
      const optSha = s.optimization?.candidate_commit_sha?.slice(0, 8);
      const chain = baseSha && optSha && baseSha !== optSha
        ? ` | baseline ${baseSha} -> opt ${optSha}`
        : '';
      lines.push(`  ${S.green(`sealed: ${s.sealed_tag || 'yes'}`)}${S.dim(chain)}`);
      if (s.optimization?.summary) {
        lines.push(`  ${S.magenta('opt:')} ${truncate(s.optimization.summary, cols - 8)}`);
      }
    } else {
      lines.push(`  waiting: ${s.waiting_on}`);
    }

    if (s.active_verification) {
      const av = s.active_verification;
      lines.push(
        `  ${S.boldCyan(`verify[${av.attempt_id}]:`)} phase=${av.phase} suite=${av.current_suite ?? '-'} test=${av.current_test ?? '-'} elapsed=${formatMs(av.elapsed_ms)} rem=${formatMs(av.remaining_budget_ms)}${av.stale ? ' STALE' : ''}`,
      );
    }

    // Per-stage chronological events (filter noisy VERIFICATION_STARTED / SEALING_STARTED only when over budget)
    const rawEvs = s.events || [];
    let displayEvs = rawEvs;
    if (displayEvs.length > perStageEventBudget) {
      const filtered = rawEvs.filter((e) => e.type !== 'VERIFICATION_STARTED' && e.type !== 'SEALING_STARTED' && e.type !== 'PROOF_INVALIDATED');
      displayEvs = filtered.length > perStageEventBudget
        ? filtered.slice(-perStageEventBudget)
        : filtered;
    }
    if (displayEvs.length === 0) {
      lines.push(S.dim('  (no events yet)'));
    } else {
      const omitted = rawEvs.length - displayEvs.length;
      if (omitted > 0 && rawEvs.length > perStageEventBudget) {
        // Compact milestones view; no clutter needed
      }
      for (const ev of displayEvs) {
        lines.push(summarizeEvent(ev, S, cols));
      }
    }
  }

  // Show upcoming unstarted stages (up to Stage 4) as clean compact slots
  const maxSeen = Math.max(0, ...snapshot.stages.map((s) => s.stage));
  if (useColor && maxSeen < 4) {
    for (let next = maxSeen + 1; next <= 4; next += 1) {
      lines.push(S.dim(thin));
      lines.push(S.dim(`Stage ${next} [PENDING]  awaiting Stage ${next - 1} seal`));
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
    const isTty = Boolean(process.stdout.isTTY);
    if (opts.watch && !opts.json && isTty) {
      process.stdout.write('\x1Bc');
    }
    const output = opts.json
      ? JSON.stringify(snap, null, 2) + '\n'
      : formatDashboard(snap, {
        color: isTty,
        cols: process.stdout.columns || 96,
        rows: process.stdout.rows || 54,
      });
    process.stdout.write(output);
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
