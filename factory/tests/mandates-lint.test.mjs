import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANDATES_DIR = path.resolve(__dirname, '../mandates');
const ARENA_DIR = path.resolve(__dirname, '../../arena');
const HARNESS_ROOTS = [
  path.join(ARENA_DIR, 'tlv-buildathon-2026'),
  path.join(ARENA_DIR, 'starfield-buildathon-2026'),
].filter((dir) => fs.existsSync(path.join(dir, 'harness')));

test('all 6 master English mandates pass harness check._mandates and vocabulary.py across all available harness packages and tracks (0 violations)', () => {
  const expectedFiles = ['builder-5seat.md', 'builder.md', 'coordinator.md', 'optimizer.md', 'spec-auditor.md', 'verifier.md'];
  const actualFiles = fs.readdirSync(MANDATES_DIR).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(actualFiles, expectedFiles);
  assert.ok(HARNESS_ROOTS.length > 0, 'Expected at least one harness package in arena/');

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'df-mandate-lint-'));
  try {
    const destMandates = path.join(tmpRepo, 'mandates');
    fs.mkdirSync(destMandates, { recursive: true });
    for (const file of expectedFiles) {
      fs.copyFileSync(path.join(MANDATES_DIR, file), path.join(destMandates, file));
    }

    for (const harnessRoot of HARNESS_ROOTS) {
      const venvPy = path.join(harnessRoot, '.venv', 'bin', 'python');
      const pythonBin = fs.existsSync(venvPy) ? venvPy : 'python3';
      const out = execFileSync(
        pythonBin,
        [
          '-c',
          [
            'import json, pathlib, sys',
            `sys.path.insert(0, ${JSON.stringify(harnessRoot)})`,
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
        assert.deepEqual(
          problems,
          [],
          `Mandate lint failed for ${path.basename(harnessRoot)} track ${track}: ${problems.join(' | ')}`,
        );
      }
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
