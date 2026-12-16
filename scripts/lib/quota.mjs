import fs from 'node:fs';
import path from 'node:path';

const QUOTA_LINE = /RESOURCE_EXHAUSTED|ResourceExhausted|Individual quota/i;
const RESET_RE = /Resets in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i;
const STAMP_RE = /^[A-Z](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d+)?/;

export function parseAcpTimestamp(line, now = new Date()) {
  const match = STAMP_RE.exec(line);
  if (!match) return null;
  const year = now.getFullYear();
  const make = (y) => new Date(
    y,
    Number(match[1]) - 1,
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
  );
  let stamp = make(year);
  if (stamp.getTime() - now.getTime() > 180 * 24 * 60 * 60 * 1000) {
    stamp = make(year - 1);
  }
  return stamp;
}

export function parseResetDuration(line) {
  const match = RESET_RE.exec(line);
  if (!match) return null;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  const ms = ((hours * 60 + minutes) * 60 + seconds) * 1000;
  return ms > 0 ? ms : null;
}

/**
 * Parse the newest quota line from an Antigravity ACP log.
 * The final "Resets in 65h18m10s" line is the authoritative reset hint; an
 * older exhausted line whose reset moment has passed does not block a run.
 */
export function parseAcpQuota(logText, now = new Date()) {
  const lines = String(logText || '').split('\n');
  let best = null;
  for (const line of lines) {
    if (!QUOTA_LINE.test(line)) continue;
    const at = parseAcpTimestamp(line, now);
    if (!at) continue;
    const durationMs = parseResetDuration(line);
    const resetAt = durationMs ? new Date(at.getTime() + durationMs) : null;
    const resetText = (RESET_RE.exec(line) || [null, null])[0] || null;
    const candidate = {
      at: at.toISOString(),
      resetAt: resetAt ? resetAt.toISOString() : null,
      resetText,
      active: resetAt ? resetAt.getTime() > now.getTime() : true,
      line: line.slice(0, 500),
    };
    if (!best || at.getTime() >= new Date(best.at).getTime()) best = candidate;
  }
  return best;
}

export function findLatestAcpLog(agyGeminiDir) {
  const logDir = path.join(agyGeminiDir, 'antigravity-cli', 'log');
  if (!fs.existsSync(logDir)) return null;
  const candidates = fs.readdirSync(logDir)
    .filter((name) => /^acp-server-.*\.log$/.test(name))
    .map((name) => {
      const file = path.join(logDir, name);
      const stat = fs.statSync(file);
      return { file, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.length > 0 ? candidates[0].file : null;
}

export function readAcpQuota(agyGeminiDir, now = new Date()) {
  if (!agyGeminiDir) return null;
  const logPath = findLatestAcpLog(agyGeminiDir);
  if (!logPath) return null;
  const text = fs.readFileSync(logPath, 'utf8');
  const quota = parseAcpQuota(text, now);
  return quota ? { ...quota, logPath } : { logPath, active: false, at: null, resetAt: null };
}

export function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // A truncated final line is normal while a process is writing; ignore it.
    }
  }
  return rows;
}

export function readSeatHomesEnv(runRoot) {
  const file = runRoot ? path.join(runRoot, 'scratch', 'seat-homes.env') : null;
  if (!file || !fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!match) continue;
    out[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

export function lastTimestamp(rows, key = 'timestamp') {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const value = rows[i]?.[key];
    if (typeof value === 'string' && value) {
      const date = new Date(value);
      if (!Number.isNaN(date.getTime())) return date;
    }
  }
  return null;
}

/**
 * Evaluate a run root for the two silent failure modes we have actually seen:
 * a provider quota wall (run 10) and a room that went quiet without completing.
 */
export function evaluateRun({
  runRoot,
  agyGeminiDir,
  now = new Date(),
  idleMinutes = 10,
} = {}) {
  const events = readJsonl(path.join(runRoot, 'scratch', 'events.jsonl'));
  const usage = readJsonl(path.join(runRoot, 'scratch', 'logs', 'llm-usage.jsonl'));
  const lastEventAt = lastTimestamp(events);
  const lastLlmAt = lastTimestamp(usage);
  const progressTimes = [lastEventAt, lastLlmAt].filter(Boolean).map((d) => d.getTime());
  const lastProgressAt = progressTimes.length > 0 ? new Date(Math.max(...progressTimes)) : null;
  const idleMs = lastProgressAt ? Math.max(0, now.getTime() - lastProgressAt.getTime()) : null;
  const quota = readAcpQuota(agyGeminiDir, now);
  const quotaActive = Boolean(quota && quota.active);
  const stall = Boolean(lastProgressAt && idleMs !== null
    && idleMs >= idleMinutes * 60 * 1000 && !quotaActive);
  const lastEvent = events.length > 0 ? events[events.length - 1] : null;
  return {
    checkedAt: now.toISOString(),
    runRoot,
    lastEventAt: lastEventAt ? lastEventAt.toISOString() : null,
    lastLlmAt: lastLlmAt ? lastLlmAt.toISOString() : null,
    lastProgressAt: lastProgressAt ? lastProgressAt.toISOString() : null,
    lastEventType: lastEvent?.event_type || null,
    lastEventState: lastEvent?.new_state || lastEvent?.current_state || null,
    idleMinutes: idleMs === null ? null : Math.floor(idleMs / 60000),
    quota,
    quotaActive,
    stall,
  };
}

export function loadSeatHomeDefaults(runRoot) {
  const env = readSeatHomesEnv(runRoot);
  return {
    codexHome: env.DF_CODEX_HOME || null,
    chatgptHome: env.DF_CHATGPT_CODEX_HOME || null,
    agyDir: env.DF_AGY_GEMINI_DIR || null,
  };
}

export function homeLooksFresh(dir) {
  if (!dir || !fs.existsSync(dir)) return true;
  const suspicious = [
    'sessions',
    'memories_1.sqlite',
    'thread_history_1.sqlite',
    'turn_metadata_1.sqlite',
    'logs_2.sqlite',
    'skills',
  ];
  return !suspicious.some((name) => fs.existsSync(path.join(dir, name)));
}

export function agyLooksFresh(dir) {
  if (!dir || !fs.existsSync(dir)) return true;
  return !fs.existsSync(path.join(dir, 'antigravity-cli', 'conversation_summaries.db'))
    && !fs.existsSync(path.join(dir, 'antigravity-cli', 'conversations'));
}
