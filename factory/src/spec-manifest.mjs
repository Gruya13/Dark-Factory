import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SPEC_MANIFEST_VERSION = 1;

export function sha256Utf8(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function specTextMatchesCanonical(specText, canonicalText) {
  if (typeof specText !== 'string' || typeof canonicalText !== 'string') return false;
  if (specText === canonicalText) return true;
  return specText.replace(/\r\n/g, '\n').trim() === canonicalText.replace(/\r\n/g, '\n').trim();
}

export function specManifestPath(scratchDir) {
  return path.join(path.resolve(scratchDir), 'specs', 'manifest.json');
}

function atomicWriteWithMode(targetPath, content, mode = 0o644) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`,
  );
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, targetPath);
}

function normalizeStagesList(stages) {
  if (typeof stages === 'string') {
    return stages
      .split(/[\s,]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 8);
  }
  if (Array.isArray(stages)) {
    return stages
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 8);
  }
  return [1, 2, 3, 4];
}

export function createSpecManifest({
  scratchDir,
  specDir,
  stages = [1, 2, 3, 4],
  verificationMode = 'internal',
  track = null,
}) {
  if (!scratchDir || typeof scratchDir !== 'string') {
    const err = new Error('SPEC_SOURCE_MISSING: scratchDir is required to create spec manifest.');
    err.code = 'SPEC_SOURCE_MISSING';
    throw err;
  }
  if (!specDir || typeof specDir !== 'string' || !fs.existsSync(specDir) || !fs.statSync(specDir).isDirectory()) {
    const err = new Error(`SPEC_SOURCE_MISSING: Specification directory does not exist: ${specDir || '(unset)'}`);
    err.code = 'SPEC_SOURCE_MISSING';
    throw err;
  }

  const resolvedSpecDir = path.resolve(specDir);
  const resolvedScratch = path.resolve(scratchDir);
  const specsDir = path.join(resolvedScratch, 'specs');
  fs.mkdirSync(specsDir, { recursive: true, mode: 0o755 });

  const stageNums = normalizeStagesList(stages);
  if (stageNums.length === 0) {
    const err = new Error('SPEC_SOURCE_MISSING: No valid stage numbers provided for spec manifest.');
    err.code = 'SPEC_SOURCE_MISSING';
    throw err;
  }

  const stageEntries = {};
  for (const s of stageNums) {
    const filename = `stage-${s}.md`;
    const sourcePath = path.join(resolvedSpecDir, filename);
    if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
      const err = new Error(`SPEC_SOURCE_MISSING: Missing specification file ${sourcePath} for Stage ${s}.`);
      err.code = 'SPEC_SOURCE_MISSING';
      err.stage = s;
      throw err;
    }
    const text = fs.readFileSync(sourcePath, 'utf8');
    if (text.trim().length === 0) {
      const err = new Error(`SPEC_SOURCE_MISSING: Empty specification file ${sourcePath} for Stage ${s}.`);
      err.code = 'SPEC_SOURCE_MISSING';
      err.stage = s;
      throw err;
    }
    const digest = sha256Utf8(text);
    const destPath = path.join(specsDir, filename);
    const existingText = fs.existsSync(destPath) && fs.statSync(destPath).isFile()
      ? fs.readFileSync(destPath, 'utf8')
      : null;
    if (existingText !== text) {
      atomicWriteWithMode(destPath, text, 0o444);
    } else {
      fs.chmodSync(destPath, 0o444);
    }
    stageEntries[String(s)] = {
      stage: s,
      file: filename,
      sha256: digest,
      bytes: Buffer.byteLength(text, 'utf8'),
      source_path: sourcePath,
    };
  }

  const manifest = {
    schema_version: SPEC_MANIFEST_VERSION,
    created_at: new Date().toISOString(),
    verification_mode: verificationMode || (track ? 'official' : 'internal'),
    track: track || null,
    spec_dir: resolvedSpecDir,
    stages: stageEntries,
  };
  const manifestPath = specManifestPath(resolvedScratch);
  atomicWriteWithMode(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o444);
  return { manifestPath, manifest };
}

export function loadSpecManifest(manifestFile) {
  if (!manifestFile) {
    return {
      ok: false,
      code: 'SPEC_SOURCE_MISSING',
      error: 'SPEC_SOURCE_MISSING: No spec manifest path configured.',
    };
  }
  const resolved = path.resolve(manifestFile);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return {
      ok: false,
      code: 'SPEC_SOURCE_MISSING',
      error: `SPEC_SOURCE_MISSING: Spec manifest file does not exist: ${resolved}`,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (!parsed || parsed.schema_version !== SPEC_MANIFEST_VERSION || !parsed.stages || typeof parsed.stages !== 'object') {
      return {
        ok: false,
        code: 'SPEC_CONFLICT',
        error: `SPEC_CONFLICT: Spec manifest ${resolved} is malformed or has unsupported schema_version.`,
      };
    }
    return { ok: true, manifest: parsed, manifestPath: resolved };
  } catch (err) {
    return {
      ok: false,
      code: 'SPEC_CONFLICT',
      error: `SPEC_CONFLICT: Failed to parse spec manifest ${resolved}: ${err.message}`,
    };
  }
}

export function validateStageAgainstManifest({
  manifest,
  scratchDir,
  specDir = null,
  stage,
  expectedSha256 = null,
  requireExpectedSha256 = false,
  specText = null,
  requireOfficial = false,
}) {
  const missingCode = requireOfficial ? 'OFFICIAL_SPEC_MISSING' : 'SPEC_SOURCE_MISSING';
  const entry = manifest?.stages?.[String(stage)] || null;
  if (!entry || typeof entry.sha256 !== 'string' || entry.sha256.length === 0) {
    return {
      ok: false,
      code: missingCode,
      stage,
      error: `${missingCode}: Stage ${stage} has no locked specification entry in spec manifest.`,
    };
  }

  const filename = entry.file || `stage-${stage}.md`;
  const persistedPath = path.join(path.resolve(scratchDir), 'specs', filename);
  const resolvedSpecDir = specDir || manifest.spec_dir || null;
  const sourcePath = resolvedSpecDir ? path.join(path.resolve(resolvedSpecDir), filename) : null;

  const hasPersisted = fs.existsSync(persistedPath) && fs.statSync(persistedPath).isFile();
  const hasSource = Boolean(sourcePath && fs.existsSync(sourcePath) && fs.statSync(sourcePath).isFile());

  if (!hasPersisted && !hasSource) {
    return {
      ok: false,
      code: missingCode,
      stage,
      expected_spec_sha256: entry.sha256,
      error: `${missingCode}: Specification source file for Stage ${stage} is missing (checked ${persistedPath}${sourcePath ? ` and ${sourcePath}` : ''}).`,
    };
  }

  let canonicalText = null;
  if (hasPersisted) {
    const persistedText = fs.readFileSync(persistedPath, 'utf8');
    const persistedSha = sha256Utf8(persistedText);
    if (persistedSha !== entry.sha256) {
      return {
        ok: false,
        code: 'SPEC_CONFLICT',
        stage,
        expected_spec_sha256: entry.sha256,
        actual_spec_sha256: persistedSha,
        error: `SPEC_CONFLICT: Persisted specification ${persistedPath} (${persistedSha}) does not match locked manifest digest (${entry.sha256}) for Stage ${stage}.`,
      };
    }
    canonicalText = persistedText;
  }

  if (hasSource) {
    const sourceText = fs.readFileSync(sourcePath, 'utf8');
    const sourceSha = sha256Utf8(sourceText);
    if (sourceSha !== entry.sha256) {
      return {
        ok: false,
        code: 'SPEC_CONFLICT',
        stage,
        expected_spec_sha256: entry.sha256,
        actual_spec_sha256: sourceSha,
        error: `SPEC_CONFLICT: Source specification ${sourcePath} (${sourceSha}) does not match locked manifest digest (${entry.sha256}) for Stage ${stage}.`,
      };
    }
    if (canonicalText === null) {
      canonicalText = sourceText;
    }
  }

  if (typeof specText === 'string' && specText.trim().length > 0) {
    const providedSha = sha256Utf8(specText);
    const matchesCanonical = canonicalText !== null && specTextMatchesCanonical(specText, canonicalText);
    if (!matchesCanonical && providedSha !== entry.sha256) {
      return {
        ok: false,
        code: 'SPEC_CONFLICT',
        stage,
        expected_spec_sha256: entry.sha256,
        provided_spec_sha256: providedSha,
        error: `SPEC_CONFLICT: Provided Stage ${stage} spec_text (${providedSha}) does not match locked manifest specification (${entry.sha256}). Refusing spec substitution.`,
      };
    }
  }

  const hasExpectedSha = typeof expectedSha256 === 'string' && expectedSha256.length > 0;
  if (requireExpectedSha256 && !hasExpectedSha) {
    return {
      ok: false,
      code: 'SPEC_CONFLICT',
      stage,
      expected_spec_sha256: entry.sha256,
      actual_spec_sha256: null,
      error: `SPEC_CONFLICT: Stage ${stage} state is missing spec_sha256 for locked manifest verification (${entry.sha256}).`,
    };
  }
  if (hasExpectedSha && expectedSha256 !== entry.sha256) {
    return {
      ok: false,
      code: 'SPEC_CONFLICT',
      stage,
      expected_spec_sha256: entry.sha256,
      actual_spec_sha256: expectedSha256,
      error: `SPEC_CONFLICT: Stage ${stage} state spec_sha256 (${expectedSha256}) does not match locked manifest specification (${entry.sha256}).`,
    };
  }

  return {
    ok: true,
    stage,
    entry,
    canonicalText,
    specSha256: entry.sha256,
  };
}

function runCli(argv) {
  let scratchDir = '';
  let specDir = '';
  let stages = '1 2 3 4';
  let verificationMode = 'internal';
  let track = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--scratch-dir' && i + 1 < argv.length) {
      scratchDir = argv[++i];
    } else if (arg === '--spec-dir' && i + 1 < argv.length) {
      specDir = argv[++i];
    } else if (arg === '--stages' && i + 1 < argv.length) {
      stages = argv[++i];
    } else if (arg === '--verification-mode' && i + 1 < argv.length) {
      verificationMode = argv[++i];
    } else if (arg === '--track' && i + 1 < argv.length) {
      track = argv[++i];
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  const { manifestPath, manifest } = createSpecManifest({
    scratchDir,
    specDir,
    stages,
    verificationMode,
    track: track || null,
  });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    manifest_path: manifestPath,
    stages: Object.keys(manifest.stages),
  })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.code || 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}
