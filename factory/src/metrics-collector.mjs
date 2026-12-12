import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function atomicWriteJson(filePath, data) {
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, absPath);
}

function readMemorySealedStages(scratchDir) {
  const memoryPath = path.join(scratchDir, 'MEMORY.md');
  const map = new Map();
  if (!fs.existsSync(memoryPath)) return map;
  const content = fs.readFileSync(memoryPath, 'utf8');
  const regex = /^-\s+Stage\s+(\d+)\s+sealed:\s+main=([0-9a-f]+).*?\btag=(\S+)/gm;
  for (const match of content.matchAll(regex)) {
    const stageNum = Number(match[1]);
    map.set(stageNum, { mainCommitSha: match[2], tag: match[3] });
  }
  return map;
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
  let totalEscalations3Strike = 0;
  const memorySealedByStage = readMemorySealedStages(absScratch);

  for (let stage = 1; stage <= 4; stage += 1) {
    const statePath = path.join(absScratch, `stage-${stage}-state.json`);
    if (!fs.existsSync(statePath)) continue;

    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const verifications = Object.values(state.verifications || {});
    const verifyAttempts = verifications.length;
    const failedVerifies = verifications.filter((v) => v && v.ok === false);
    // An auditor catch is a verify run where isolated blind suite(s) failed before seal.
    const auditorCatches = failedVerifies.filter((v) => (
      v.failure_phase === 'suites'
      || v.failurePhase === 'suites'
      || (Array.isArray(v.suites) && v.suites.some((s) => s.passed === false))
    )).length;
    const escalations3Strike = failedVerifies.length >= 3 ? Math.floor(failedVerifies.length / 3) : 0;
    const memorySealed = memorySealedByStage.get(stage);
    const sealedCommit = state.sealed?.main_commit_sha || state.sealed?.mainCommitSha || memorySealed?.mainCommitSha || null;
    const sealed = Boolean(sealedCommit);
    if (sealed) stagesPassed += 1;
    totalAuditorCatches += auditorCatches;
    totalEscalations3Strike += escalations3Strike;

    stagesSummary[String(stage)] = {
      sealed,
      tag: state.sealed?.tag ?? memorySealed?.tag ?? null,
      clausesCount: state.clauses_count ?? state.tests?.clausesCount ?? 0,
      specTestsSha256: state.spec_tests_sha256 ?? state.tests?.specTestsSha256 ?? null,
      verifyAttempts,
      failedVerifies: failedVerifies.length,
      auditorCatches,
      escalations3Strike,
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

  const metrics = {
    runId: runId || path.basename(path.dirname(absScratch)),
    generatedAt: new Date().toISOString(),
    stagesPassed,
    totalAuditorCatches,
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
