import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function atomicWriteText(filePath, content) {
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, absPath);
}

export function getMemoryPaths(scratchDir) {
  const absScratch = path.resolve(scratchDir);
  return {
    markdownPath: path.join(absScratch, 'MEMORY.md'),
    jsonPath: path.join(absScratch, 'memory.json'),
  };
}

/**
 * Reset internal factory memory cleanly at the start of a fresh run (never placed inside result/).
 */
export function resetMemory(scratchDir) {
  const { markdownPath, jsonPath } = getMemoryPaths(scratchDir);
  atomicWriteText(markdownPath, '# Dark Factory Run Memory\n');
  atomicWriteText(jsonPath, JSON.stringify({ entries: [] }, null, 2) + '\n');
  return { markdownPath, jsonPath };
}

/**
 * Read current structured and markdown memory from scratchDir.
 */
export function readMemory(scratchDir) {
  const { markdownPath, jsonPath } = getMemoryPaths(scratchDir);
  const markdown = fs.existsSync(markdownPath) ? fs.readFileSync(markdownPath, 'utf8') : '';
  let entries = [];
  if (fs.existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      if (Array.isArray(parsed?.entries)) entries = parsed.entries;
    } catch {
      entries = [];
    }
  }
  return { markdownPath, jsonPath, markdown, entries };
}

/**
 * Atomically record a sealed stage's conventions and notes (replaces any prior entry for the same stage).
 */
export function appendStageMemory({
  scratchDir,
  stage,
  commitSha,
  tag,
  conventions = [],
  notes = '',
}) {
  if (!Number.isInteger(stage) || stage < 1 || stage > 4) {
    throw new Error(`Invalid stage ${String(stage)}: expected integer 1..4`);
  }
  if (!commitSha || typeof commitSha !== 'string') {
    throw new Error('commitSha must be a non-empty string');
  }

  const { markdownPath, jsonPath, entries } = readMemory(scratchDir);
  const cleanConventions = (Array.isArray(conventions) ? conventions : [])
    .map((c) => String(c).trim())
    .filter(Boolean);

  const nextEntry = {
    stage,
    commitSha,
    tag: tag || `stage-${stage}-green`,
    conventions: cleanConventions,
    notes: String(notes || '').trim(),
    recordedAt: new Date().toISOString(),
  };

  const filtered = entries.filter((e) => e.stage !== stage);
  filtered.push(nextEntry);
  filtered.sort((a, b) => a.stage - b.stage);

  const mdLines = ['# Dark Factory Run Memory', ''];
  for (const entry of filtered) {
    mdLines.push(`## Stage ${entry.stage} — \`${entry.tag}\` (\`${entry.commitSha.slice(0, 12)}\`)`);
    mdLines.push(`- Recorded: ${entry.recordedAt}`);
    for (const conv of entry.conventions) {
      mdLines.push(`- Convention: ${conv}`);
    }
    if (entry.notes) {
      mdLines.push(`- Notes: ${entry.notes}`);
    }
    mdLines.push('');
  }

  atomicWriteText(jsonPath, JSON.stringify({ entries: filtered }, null, 2) + '\n');
  atomicWriteText(markdownPath, mdLines.join('\n'));
  return { markdownPath, jsonPath, entry: nextEntry, entries: filtered };
}
