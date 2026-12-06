import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANDATES_DIR = path.resolve(__dirname, '../mandates');
const HARNESS_ROOT = '/home/gru/Projects/Dark-Factory/arena/tlv-buildathon-2026';
const HARNESS_PYTHON = path.join(HARNESS_ROOT, '.venv', 'bin', 'python');

test('all 4 master English mandates pass harness check._mandates and vocabulary.py across all tracks (0 violations)', () => {
  const expectedFiles = ['builder.md', 'coordinator.md', 'spec-auditor.md', 'verifier.md'];
  const actualFiles = fs.readdirSync(MANDATES_DIR).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(actualFiles, expectedFiles);

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mandate-lint-'));
  try {
    const destMandates = path.join(tmpRepo, 'mandates');
    fs.mkdirSync(destMandates, { recursive: true });
    for (const file of expectedFiles) {
      fs.copyFileSync(path.join(MANDATES_DIR, file), path.join(destMandates, file));
    }

    const out = execFileSync(
      HARNESS_PYTHON,
      [
        '-c',
        [
          'import json, pathlib, sys',
          `sys.path.insert(0, ${JSON.stringify(HARNESS_ROOT)})`,
          'from harness import check',
          'from harness.challenges import available',
          `root = pathlib.Path(${JSON.stringify(tmpRepo)})`,
          'report = {}',
          'for track in available():',
          '    report[track] = check._mandates(root, track)',
          'print(json.dumps(report))',
        ].join('\n'),
      ],
      { encoding: 'utf8' },
    );

    const report = JSON.parse(out.trim());
    for (const [track, problems] of Object.entries(report)) {
      assert.deepEqual(problems, [], `Mandate lint failed for track ${track}: ${problems.join(' | ')}`);
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
