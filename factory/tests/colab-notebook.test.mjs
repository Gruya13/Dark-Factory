import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const NOTEBOOK_PATH = path.join(REPO_ROOT, 'colab', 'dark_factory_vllm.ipynb');
const SETUP_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'setup-codex-home.sh');

const SECRET_PATTERNS = [
  { name: 'OpenAI key', regex: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { name: 'GitHub token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'HuggingFace token', regex: /\bhf_[A-Za-z0-9]{20,}\b/ },
  { name: 'AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Google API key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'Slack token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'JWT / Cloudflare token', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'Private key block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

function assertNoSecrets(content, label) {
  for (const { name, regex } of SECRET_PATTERNS) {
    assert.equal(
      regex.test(content),
      false,
      `${label} must not contain secret pattern (${name})`,
    );
  }
}

test('colab/dark_factory_vllm.ipynb is valid nbformat 4.5 with dual tunnel modes, strict tool_calls check, CU guard, and zero secrets', () => {
  const raw = fs.readFileSync(NOTEBOOK_PATH, 'utf8');
  assertNoSecrets(raw, 'colab/dark_factory_vllm.ipynb');

  const nb = JSON.parse(raw);
  assert.equal(nb.nbformat, 4);
  assert.equal(nb.nbformat_minor, 5);
  assert.ok(Array.isArray(nb.cells) && nb.cells.length >= 5, 'Expected at least 5 notebook cells');

  for (const cell of nb.cells) {
    assert.ok(cell.cell_type === 'code' || cell.cell_type === 'markdown', `Unexpected cell_type: ${cell.cell_type}`);
    assert.ok(Array.isArray(cell.source), 'Each cell source should be a string array');
  }

  const combinedSource = nb.cells.map((c) => c.source.join('')).join('\n');

  // Dual tunnel modes
  assert.match(combinedSource, /TUNNEL_MODE\s*=\s*"localhost_run"/);
  assert.match(combinedSource, /localhost_run/);
  assert.match(combinedSource, /cloudflare_named/);
  assert.match(combinedSource, /nokey@localhost\.run/);
  assert.match(combinedSource, /lhr\.life/);
  assert.match(combinedSource, /userdata\.get\("CLOUDFLARED_TOKEN"\)/);
  assert.match(combinedSource, /PUBLIC_TUNNEL_URL/);
  assert.match(combinedSource, /"cloudflared",\s*"tunnel"/);

  // Drive cache & model config
  assert.match(combinedSource, /\/content\/drive\/MyDrive\/dark-factory-hf-cache/);
  assert.match(combinedSource, /CHAT_TEMPLATE_PATH/);

  // Strict structured tool_calls sanity check
  assert.match(combinedSource, /\.get\("tool_calls"\)/);
  assert.match(combinedSource, /isinstance\(tool_calls,\s*list\)/);
  assert.match(combinedSource, /raise\s+AssertionError/);

  // Unconditional runtime.unassign() watchdog cleanup
  const watchdogCell = nb.cells.find((c) => c.source.join('').includes('runtime.unassign()'));
  assert.ok(watchdogCell, 'Expected a watchdog cell calling runtime.unassign()');
  const watchdogSrc = watchdogCell.source.join('');
  assert.match(watchdogSrc, /finally:/);
  assert.match(watchdogSrc, /runtime\.unassign\(\)/);
  assert.match(watchdogSrc, /\.terminate\(\)/);
});

test('scripts/setup-codex-home.sh is executable, idempotent, and generates valid isolated config.toml', () => {
  fs.accessSync(SETUP_SCRIPT_PATH, fs.constants.X_OK);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'df-codex-home-test-'));
  const codexHome = path.join(tmpRoot, '.codex-dark-factory');
  const trustDirA = path.join(tmpRoot, 'workspace-a');
  const trustDirB = path.join(tmpRoot, 'workspace-b');
  fs.mkdirSync(trustDirA, { recursive: true });
  fs.mkdirSync(trustDirB, { recursive: true });

  const args = [
    '--codex-home', codexHome,
    '--proxy-url', 'http://127.0.0.1:8080/v1',
    '--model', 'qwen2.5-14b',
    '--mcp-script', '/home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs',
    '--trust-dir', trustDirA,
    '--trust-dir', trustDirB,
    '--trust-dir', trustDirA, // duplicate should be deduplicated
  ];

  try {
    // Run twice to verify idempotency
    execFileSync(SETUP_SCRIPT_PATH, args, { encoding: 'utf8' });
    const firstConfig = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');

    execFileSync(SETUP_SCRIPT_PATH, args, { encoding: 'utf8' });
    const secondConfig = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');

    assert.equal(secondConfig, firstConfig, 'Running setup-codex-home.sh twice must be idempotent');
    assertNoSecrets(secondConfig, 'generated config.toml');

    assert.match(secondConfig, /^model_provider = "factory"$/m);
    assert.match(secondConfig, /^model = "qwen2\.5-14b"$/m);
    assert.match(secondConfig, /^approval_policy = "never"$/m);
    assert.match(secondConfig, /^\[model_providers\.factory\]$/m);
    assert.match(secondConfig, /^base_url = "http:\/\/127\.0\.0\.1:8080\/v1"$/m);
    assert.match(secondConfig, /^wire_api = "responses"$/m);
    assert.match(secondConfig, /^\[mcp_servers\.factory\]$/m);
    assert.match(secondConfig, /^tool_timeout_sec = 600$/m);
    assert.match(secondConfig, /^default_tools_approval_mode = "approve"$/m);

    assert.ok(
      secondConfig.includes(`[projects.${JSON.stringify(trustDirA)}]\ntrust_level = "trusted"`),
      'Expected trustDirA trusted project block',
    );
    assert.ok(
      secondConfig.includes(`[projects.${JSON.stringify(trustDirB)}]\ntrust_level = "trusted"`),
      'Expected trustDirB trusted project block',
    );

    const trustDirACount = secondConfig.split(`[projects.${JSON.stringify(trustDirA)}]`).length - 1;
    assert.equal(trustDirACount, 1, 'Duplicate --trust-dir entries should be deduplicated');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
