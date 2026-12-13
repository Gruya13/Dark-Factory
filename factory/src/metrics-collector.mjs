import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { eventsLogPath, replayEventLog } from './event-log.mjs';

function atomicWriteJson(filePath, data) {
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, absPath);
}

function safeDiffMs(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, b - a);
}

function readMemorySealedStages(scratchDir) {
  const memoryPath = path.join(scratchDir, 'MEMORY.md');
  const map = new Map();
  if (!fs.existsSync(memoryPath)) return map;
  const content = fs.readFileSync(memoryPath, 'utf8');
  const legacyRegex = /^-\s+Stage\s+(\d+)\s+sealed:\s+main=([0-9a-f]+).*?\btag=(\S+)/gm;
  for (const match of content.matchAll(legacyRegex)) {
    map.set(Number(match[1]), { mainCommitSha: match[2], tag: match[3] });
  }
  const headingRegex = /^##\s+Stage\s+(\d+)\s+[—-]\s+`([^`]+)`\s+\(`([0-9a-f]+)`\)/gm;
  for (const match of content.matchAll(headingRegex)) {
    map.set(Number(match[1]), { mainCommitSha: match[3], tag: match[2] });
  }
  return map;
}

function parseVerificationIdentity(key, record) {
  const sep = key.includes('::') ? '::' : ':';
  const parts = key.split(sep);
  return {
    commitSha: record?.commit_sha || record?.commitSha || parts[0] || null,
    testsSha: record?.spec_tests_sha256 || record?.specTestsSha256 || parts[1] || null,
    record,
  };
}

function classifySuiteFailures(verificationsObj) {
  const entries = Object.entries(verificationsObj || {}).map(([k, v]) => parseVerificationIdentity(k, v));
  const passing = entries.filter((e) => e.record && e.record.ok === true);
  let auditorCatches = 0;
  let testDefectFailures = 0;
  let ambiguousSuiteFailures = 0;

  for (const e of entries) {
    const v = e.record;
    if (!v || v.ok !== false) continue;
    const isSuiteFail = (
      v.failure_phase === 'suites'
      || v.failurePhase === 'suites'
      || (Array.isArray(v.suites) && v.suites.some((s) => s.passed === false))
    );
    if (!isSuiteFail) continue;

    const fixedByCodeOnly = passing.some((p) => (
      p.commitSha && e.commitSha && p.commitSha !== e.commitSha
      && p.testsSha && e.testsSha && p.testsSha === e.testsSha
    ));
    if (fixedByCodeOnly) {
      auditorCatches += 1;
      continue;
    }

    const fixedByTestsOnly = passing.some((p) => (
      p.commitSha && e.commitSha && p.commitSha === e.commitSha
      && p.testsSha && e.testsSha && p.testsSha !== e.testsSha
    ));
    if (fixedByTestsOnly) {
      testDefectFailures += 1;
      continue;
    }

    ambiguousSuiteFailures += 1;
  }

  return { auditorCatches, testDefectFailures, ambiguousSuiteFailures };
}

/**
 * Collect objective run metrics (`metrics.json`) from `scratch/stage-*-state.json` and `llm-usage.jsonl`
 * for evidence-based Run #1 vs #2 vs #3 comparisons in FACTORY.md.
 */
export function collectRunMetrics({
  scratchDir,
  usageLogPath = null,
  roomTranscriptPath = null,
  runId = '',
  outPath = null,
} = {}) {
  const absScratch = path.resolve(scratchDir);
  const resolvedUsageLog = usageLogPath
    ? path.resolve(usageLogPath)
    : path.join(absScratch, 'logs', 'llm-usage.jsonl');
  const resolvedTranscript = roomTranscriptPath
    ? path.resolve(roomTranscriptPath)
    : path.join(absScratch, 'logs', 'room-messages.txt');

  const stagesSummary = {};
  let stagesPassed = 0;
  let totalAuditorCatches = 0;
  let totalTestDefectFailures = 0;
  let totalAmbiguousSuiteFailures = 0;
  let totalEscalations3Strike = 0;
  let totalConfirmedEscalations = 0;
  let totalVerificationDurationMs = 0;
  let actualVerificationAttemptsTotal = 0;
  let confirmedFailuresTotal = 0;
  let infrastructureErrorsTotal = 0;
  let timeoutsTotal = 0;
  let successfulRecoveriesTotal = 0;
  let invalidatedProofsTotal = 0;
  let testRevisionsTotal = 0;
  let earliestTs = null;
  let latestTs = null;

  const memorySealedByStage = readMemorySealedStages(absScratch);
  const eventsFile = eventsLogPath(absScratch);
  const replay = fs.existsSync(eventsFile) ? replayEventLog({ eventsPath: eventsFile }) : null;
  if (replay?.metrics) {
    // Capture overall event span as baseline for totalDurationMs.
    for (const st of Object.values(replay.stages || {})) {
      const prep = st?.timestamps?.prepared_at;
      const upd = st?.timestamps?.sealed_at || st?.timestamps?.updated_at;
      if (prep && (!earliestTs || prep < earliestTs)) earliestTs = prep;
      if (upd && (!latestTs || upd > latestTs)) latestTs = upd;
    }
  }

  for (let stage = 1; stage <= 8; stage += 1) {
    const statePath = path.join(absScratch, `stage-${stage}-state.json`);
    const replayedStage = replay?.stages?.[String(stage)] || null;
    if (!fs.existsSync(statePath) && !replayedStage) continue;

    const state = fs.existsSync(statePath)
      ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
      : replayedStage;
    const replayMetrics = replay?.metrics?.stages?.[String(stage)] || null;

    const verifications = Object.values(state.verifications || {});
    const history = Array.isArray(state.verification_history) ? state.verification_history : null;
    const isV2 = (state.schema_version || 0) >= 2;
    const failedVerifies = verifications.filter((v) => v && v.ok === false);
    const {
      auditorCatches,
      testDefectFailures,
      ambiguousSuiteFailures,
    } = classifySuiteFailures(state.verifications);

    const actualAttempts = history ? history.length : (replayMetrics?.actualVerificationAttempts ?? verifications.length);
    const confirmedFailures = isV2
      ? Number(state.failure_count || 0)
      : failedVerifies.length;
    const infrastructureErrors = Number(state.infrastructure_error_count ?? replayMetrics?.infrastructureErrors ?? 0);
    const timeouts = Number(state.timeout_count ?? replayMetrics?.timeouts ?? 0);
    const successfulRecoveries = Number(state.successful_recovery_count ?? replayMetrics?.successfulRecoveries ?? 0);
    const invalidatedProofs = Number(state.invalidated_proofs_count ?? replayMetrics?.invalidatedProofs ?? 0);
    const testRevisions = Number(state.test_revisions ?? replayMetrics?.testRevisions ?? 0);
    const confirmedEscalations = isV2
      ? Number(state.confirmed_escalation_count ?? replayMetrics?.confirmedEscalations ?? 0)
      : 0;
    const escalations3Strike = isV2
      ? confirmedEscalations
      : (failedVerifies.length >= 3 ? Math.floor(failedVerifies.length / 3) : 0);

    const preparedAt = state.timestamps?.prepared_at || replayedStage?.timestamps?.prepared_at || null;
    const endAt = state.timestamps?.sealed_at || state.timestamps?.updated_at || replayedStage?.timestamps?.updated_at || null;
    if (preparedAt && (!earliestTs || preparedAt < earliestTs)) earliestTs = preparedAt;
    if (endAt && (!latestTs || endAt > latestTs)) latestTs = endAt;

    const durationMs = safeDiffMs(preparedAt, endAt) ?? replayMetrics?.durationMs ?? 0;
    const builderWaitMs = safeDiffMs(preparedAt, state.timestamps?.candidate_updated_at)
      ?? replayMetrics?.builderWaitMs
      ?? 0;
    const auditorWaitMs = safeDiffMs(preparedAt, state.timestamps?.tests_updated_at)
      ?? replayMetrics?.auditorWaitMs
      ?? 0;
    const verificationDurationMs = history
      ? history.reduce((sum, h) => sum + Number(h.duration_ms || 0), 0)
      : verifications.reduce((sum, v) => sum + Number(v.duration_ms || 0), 0);

    const memorySealed = memorySealedByStage.get(stage);
    const sealedCommit = state.sealed?.main_commit_sha || state.sealed?.mainCommitSha || memorySealed?.mainCommitSha || null;
    const sealed = Boolean(sealedCommit);
    if (sealed) stagesPassed += 1;
    totalAuditorCatches += auditorCatches;
    totalTestDefectFailures += testDefectFailures;
    totalAmbiguousSuiteFailures += ambiguousSuiteFailures;
    totalEscalations3Strike += escalations3Strike;
    totalConfirmedEscalations += confirmedEscalations;
    totalVerificationDurationMs += verificationDurationMs;
    actualVerificationAttemptsTotal += actualAttempts;
    confirmedFailuresTotal += confirmedFailures;
    infrastructureErrorsTotal += infrastructureErrors;
    timeoutsTotal += timeouts;
    successfulRecoveriesTotal += successfulRecoveries;
    invalidatedProofsTotal += invalidatedProofs;
    testRevisionsTotal += testRevisions;

    stagesSummary[String(stage)] = {
      schemaVersion: state.schema_version ?? 1,
      currentState: state.current_state ?? (sealed ? 'SEALED' : null),
      sealed,
      tag: state.sealed?.tag ?? memorySealed?.tag ?? null,
      clausesCount: state.clauses_count ?? state.tests?.clausesCount ?? 0,
      specTestsSha256: state.spec_tests_sha256 ?? state.tests?.specTestsSha256 ?? null,
      verifyAttempts: actualAttempts,
      actualVerificationAttempts: actualAttempts,
      failedVerifies: failedVerifies.length,
      auditorCatches,
      testDefectFailures,
      ambiguousSuiteFailures,
      escalations3Strike,
      confirmedEscalations,
      confirmedFailures,
      infrastructureErrors,
      timeouts,
      successfulRecoveries,
      invalidatedProofs,
      testRevisions,
      durationMs,
      builderWaitMs,
      auditorWaitMs,
      verificationDurationMs,
    };
  }

  let totalRequests = 0;
  let okRequests = 0;
  let failedRequests = 0;
  let fallbackCount = 0;
  let totalLatencyMs = 0;
  let totalInputTokens = 0;
  let totalCachedInputTokens = 0;
  let totalOutputTokens = 0;
  let firstTs = null;
  let lastTs = null;
  const byModel = {};

  if (fs.existsSync(resolvedUsageLog)) {
    const lines = fs.readFileSync(resolvedUsageLog, 'utf8').split('\n').filter((l) => l.trim().length > 0);
    for (const line of lines) {
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      totalRequests += 1;
      if (rec.status === 200) okRequests += 1;
      else failedRequests += 1;
      if (rec.fallbackUsed) fallbackCount += 1;

      const lat = Number(rec.latencyMs || 0);
      const inp = Number(rec.inputTokens || 0);
      const cached = Number(rec.cachedInputTokens || 0);
      const out = Number(rec.outputTokens || 0);

      totalLatencyMs += lat;
      totalInputTokens += inp;
      totalCachedInputTokens += cached;
      totalOutputTokens += out;

      if (rec.timestamp) {
        if (!firstTs || rec.timestamp < firstTs) firstTs = rec.timestamp;
        if (!lastTs || rec.timestamp > lastTs) lastTs = rec.timestamp;
      }

      const model = rec.requestedModel || 'unknown';
      if (!byModel[model]) {
        byModel[model] = { requests: 0, fallbackCount: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      }
      byModel[model].requests += 1;
      if (rec.fallbackUsed) byModel[model].fallbackCount += 1;
      byModel[model].inputTokens += inp;
      byModel[model].cachedInputTokens += cached;
      byModel[model].outputTokens += out;
    }
  }

  const wallClockSec = firstTs && lastTs
    ? Math.max(0, Math.round((Date.parse(lastTs) - Date.parse(firstTs)) / 1000))
    : 0;

  const acpContextByAgent = {};
  if (fs.existsSync(resolvedTranscript)) {
    const transcriptLines = fs.readFileSync(resolvedTranscript, 'utf8').split('\n');
    const acpRegex = /^(\S+)\s+\[task\]\s+(.+?)\s+\(Agent\):\s+context\s+(\d+)\/(\d+)\s+tokens/;
    for (const line of transcriptLines) {
      const m = acpRegex.exec(line.trim());
      if (!m) continue;
      const [, , agentName, usedStr, limitStr] = m;
      const used = Number(usedStr);
      const limit = Number(limitStr);
      if (!acpContextByAgent[agentName]) {
        acpContextByAgent[agentName] = {
          turns: 0,
          peakContextTokens: 0,
          lastContextTokens: 0,
          contextLimitTokens: limit,
        };
      }
      const entry = acpContextByAgent[agentName];
      entry.turns += 1;
      entry.lastContextTokens = used;
      if (used > entry.peakContextTokens) entry.peakContextTokens = used;
      entry.contextLimitTokens = limit;
    }
  }

  const totalDurationMs = Math.max(
    safeDiffMs(earliestTs, latestTs) ?? 0,
    replay?.metrics?.totalDurationMs ?? 0,
  );

  const metrics = {
    runId: runId || path.basename(path.dirname(absScratch)),
    generatedAt: new Date().toISOString(),
    stagesPassed,
    sealedStages: stagesPassed,
    totalDurationMs,
    verificationDurationMs: totalVerificationDurationMs,
    actualVerificationAttempts: actualVerificationAttemptsTotal,
    confirmedFailures: confirmedFailuresTotal,
    infrastructureErrors: infrastructureErrorsTotal,
    timeouts: timeoutsTotal,
    successfulRecoveries: successfulRecoveriesTotal,
    invalidatedProofs: invalidatedProofsTotal,
    testRevisions: testRevisionsTotal,
    confirmedEscalations: totalConfirmedEscalations,
    totalAuditorCatches,
    totalTestDefectFailures,
    totalAmbiguousSuiteFailures,
    totalEscalations3Strike,
    stages: stagesSummary,
    llm: {
      totalRequests,
      okRequests,
      failedRequests,
      fallbackCount,
      avgLatencyMs: totalRequests > 0 ? Math.round(totalLatencyMs / totalRequests) : 0,
      totalInputTokens,
      totalCachedInputTokens,
      totalOutputTokens,
      wallClockSec,
      byModel,
    },
    ...(Object.keys(acpContextByAgent).length > 0 ? { acpContextUsage: acpContextByAgent } : {}),
  };

  const targetOut = outPath ? path.resolve(outPath) : path.join(absScratch, 'metrics.json');
  atomicWriteJson(targetOut, metrics);
  return { metrics, outPath: targetOut };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--scratch-dir') {
      opts.scratchDir = argv[++i];
    } else if (arg === '--usage-log') {
      opts.usageLogPath = argv[++i];
    } else if (arg === '--room-transcript') {
      opts.roomTranscriptPath = argv[++i];
    } else if (arg === '--run-id') {
      opts.runId = argv[++i];
    } else if (arg === '--out') {
      opts.outPath = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.scratchDir) {
    throw new Error('Missing required argument: --scratch-dir <dir>');
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  const { metrics, outPath } = collectRunMetrics(opts);
  process.stdout.write(JSON.stringify({ outPath, ...metrics }, null, 2) + '\n');
}
