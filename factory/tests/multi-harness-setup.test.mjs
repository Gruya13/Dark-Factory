import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SETUP_CODEX_SCRIPT = '/home/gru/Projects/Dark-Factory/scripts/setup-codex-home.sh';
const SETUP_AGY_SCRIPT = '/home/gru/Projects/Dark-Factory/scripts/setup-agy-home.sh';
const LAUNCH_SCRIPT = '/home/gru/Projects/Dark-Factory/scripts/launch-factory-run.sh';

test('setup-codex-home.sh --auth-mode subscription writes OpenAI config without factory proxy', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-codex-sub-'));
  const sourceAuth = path.join(tmpDir, 'src-auth.json');
  const codexHome = path.join(tmpDir, 'codex-chatgpt');
  const trustDir = path.join(tmpDir, 'auditor');
  fs.mkdirSync(trustDir, { recursive: true });
  fs.writeFileSync(sourceAuth, '{"access_token":"dummy-test-token"}\n', { mode: 0o600 });

  try {
    execFileSync(
      SETUP_CODEX_SCRIPT,
      [
        '--auth-mode', 'subscription',
        '--source-auth', sourceAuth,
        '--codex-home', codexHome,
        '--model', 'gpt-6.2-sol',
        '--reasoning-effort', 'high',
        '--disable-shell',
        '--mcp-script', '/home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs',
        '--mcp-arg', '--run-root',
        '--mcp-arg', tmpDir,
        '--trust-dir', trustDir,
      ],
      { encoding: 'utf8' },
    );

    const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    assert.doesNotMatch(cfg, /model_provider\s*=\s*"factory"/);
    assert.doesNotMatch(cfg, /\[model_providers\.factory\]/);
    assert.match(cfg, /^model = "gpt-6\.2-sol"$/m);
    assert.match(cfg, /^model_reasoning_effort = "high"$/m);
    assert.match(cfg, /\[features\]\nshell_tool = false/);
    assert.match(cfg, /\[mcp_servers\.factory\]/);
    assert.match(cfg, /"--run-root"/);

    const copiedAuth = path.join(codexHome, 'auth.json');
    assert.ok(fs.existsSync(copiedAuth));
    assert.equal(fs.statSync(copiedAuth).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('setup-agy-home.sh creates isolated factory-only MCP config, GEMINI.md mandate, settings, and auth symlinks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-agy-home-'));
  const srcGemini = path.join(tmpDir, 'src-gemini');
  const dstGemini = path.join(tmpDir, 'dst-gemini');
  const mandateSrc = path.join(tmpDir, 'builder.md');
  fs.mkdirSync(srcGemini, { recursive: true });
  fs.writeFileSync(path.join(srcGemini, 'oauth_creds.json'), '{"refresh_token":"dummy"}\n');
  fs.writeFileSync(path.join(srcGemini, 'state.json'), '{}\n');
  fs.writeFileSync(mandateSrc, 'Harness: Antigravity\nModel: gemini-4-hydrogen-high\n\n# Role: Builder\n');

  try {
    execFileSync(
      SETUP_AGY_SCRIPT,
      [
        '--gemini-dir', dstGemini,
        '--source-gemini-dir', srcGemini,
        '--model-label', 'Gemini 4 Hydrogen (High)',
        '--mcp-script', '/home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs',
        '--run-root', path.join(tmpDir, 'run'),
        '--seat-role', 'builder',
        '--instructions-file', mandateSrc,
        '--trust-dir', path.join(tmpDir, 'run', 'scratch', 'worktrees'),
      ],
      { encoding: 'utf8' },
    );

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(dstGemini, 'config', 'mcp_config.json'), 'utf8'));
    assert.deepEqual(Object.keys(mcpCfg.mcpServers), ['factory']);
    assert.equal(mcpCfg.mcpServers.factory.env.DF_SEAT_ROLE, 'builder');
    assert.ok(mcpCfg.mcpServers.factory.args.includes('--run-root'));

    const settings = JSON.parse(fs.readFileSync(path.join(dstGemini, 'antigravity-cli', 'settings.json'), 'utf8'));
    assert.equal(settings.model, 'Gemini 4 Hydrogen (High)');
    assert.equal(settings.toolPermission, 'always-proceed');
    assert.equal(settings.allowNonWorkspaceAccess, false);

    const geminiMd = fs.readFileSync(path.join(dstGemini, 'config', 'GEMINI.md'), 'utf8');
    assert.match(geminiMd, /^Harness: Antigravity$/m);
    assert.ok(fs.existsSync(path.join(dstGemini, 'config', '.migrated')));
    assert.ok(fs.lstatSync(path.join(dstGemini, 'oauth_creds.json')).isSymbolicLink());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('launch-factory-run.sh --preset 3-frontier --dry-run syncs multi-harness mandates cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-3frontier-dry-'));
  const runId = `test-3frontier-${Date.now()}`;
  const runRoot = `/home/gru/Projects/Dark-Factory/runs/${runId}`;
  const proxyHome = path.join(tmpDir, 'codex-proxy');
  const chatgptHome = path.join(tmpDir, 'codex-chatgpt');
  const agyDir = path.join(tmpDir, 'gemini-builder');

  try {
    const out = execFileSync(
      LAUNCH_SCRIPT,
      [
        '--preset', '3-frontier',
        '--run-id', runId,
        '--track', 'toy',
        '--codex-home', proxyHome,
        '--chatgpt-codex-home', chatgptHome,
        '--agy-gemini-dir', agyDir,
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    assert.match(out, /DRY_RUN_OK preset=3-frontier/);

    const builderMandate = fs.readFileSync(path.join(runRoot, 'result', 'mandates', 'df14-builder.md'), 'utf8');
    const auditorMandate = fs.readFileSync(path.join(runRoot, 'result', 'mandates', 'df14-spec-auditor.md'), 'utf8');
    const verifierMandate = fs.readFileSync(path.join(runRoot, 'result', 'mandates', 'spike-verifier.md'), 'utf8');
    assert.match(builderMandate, /^Harness: Antigravity$/m);
    assert.match(builderMandate, /^Model: gemini-4-neon-high$/m);
    assert.match(auditorMandate, /^Model: gpt-6\.3-astra$/m);
    assert.match(verifierMandate, /^Model: deepseek-flash$/m);

    assert.ok(fs.existsSync(path.join(runRoot, 'scratch', 'worktrees', 'GEMINI.md')));
    assert.ok(!fs.existsSync(path.join(runRoot, 'result', 'GEMINI.md')));
    assert.ok(fs.existsSync(path.join(agyDir, 'config', 'GEMINI.md')));
    assert.ok(fs.existsSync(path.join(agyDir, 'config', 'mcp_config.json')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test('launch-factory-run.sh --preset 3-frontier-swapped --fresh-seat-homes isolates Builder on Codex and Spec-Auditor on Antigravity', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-3frontier-swap-'));
  const runId = `test-swapped-${Date.now()}`;
  const runRoot = `/home/gru/Projects/Dark-Factory/runs/${runId}`;

  try {
    const out = execFileSync(
      LAUNCH_SCRIPT,
      [
        '--preset', '3-frontier-swapped',
        '--run-id', runId,
        '--track', 'toy',
        '--fresh-seat-homes',
        '--seat-home-root', tmpDir,
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    assert.match(out, /DRY_RUN_OK preset=3-frontier-swapped/);

    const builderMandate = fs.readFileSync(path.join(runRoot, 'result', 'mandates', 'df14-builder.md'), 'utf8');
    const auditorMandate = fs.readFileSync(path.join(runRoot, 'result', 'mandates', 'df14-spec-auditor.md'), 'utf8');
    assert.match(builderMandate, /^Harness: Codex$/m);
    assert.match(builderMandate, /^Model: gpt-6\.3-astra$/m);
    assert.match(auditorMandate, /^Harness: Antigravity$/m);
    assert.match(auditorMandate, /^Model: gemini-4-neon-high$/m);

    // GEMINI.md goes to auditor workspace ONLY, never worktrees.
    assert.ok(fs.existsSync(path.join(runRoot, 'scratch', 'auditor', 'GEMINI.md')));
    assert.ok(!fs.existsSync(path.join(runRoot, 'scratch', 'worktrees', 'GEMINI.md')));

    const agyDir = path.join(tmpDir, `.gemini-df-auditor-${runId}`);
    const agyMcp = JSON.parse(fs.readFileSync(path.join(agyDir, 'config', 'mcp_config.json'), 'utf8'));
    assert.equal(agyMcp.mcpServers.factory.env.DF_SEAT_ROLE, 'spec-auditor');
    const agySettings = JSON.parse(fs.readFileSync(path.join(agyDir, 'antigravity-cli', 'settings.json'), 'utf8'));
    assert.equal(agySettings.model, 'Gemini 4 Neon (High)');
    assert.equal(agySettings.allowNonWorkspaceAccess, false);
    assert.ok(agySettings.trustedWorkspaces.every((w) => w.includes('/scratch/auditor')));
    assert.ok(!agySettings.trustedWorkspaces.some((w) => w.includes('worktrees') || w.includes('/result')));

    const chatgptHome = path.join(tmpDir, `.codex-df-chatgpt-${runId}`);
    if (fs.existsSync(path.join(chatgptHome, 'config.toml'))) {
      const codexCfg = fs.readFileSync(path.join(chatgptHome, 'config.toml'), 'utf8');
      assert.match(codexCfg, /^model = "gpt-6\.3-astra"$/m);
      assert.match(codexCfg, /^model_reasoning_effort = "high"$/m);
      assert.doesNotMatch(codexCfg, /shell_tool = false/);
      assert.match(codexCfg, /scratch\/worktrees/);
      assert.doesNotMatch(codexCfg, /scratch\/auditor/);
    }

    const builderWrapper = fs.readFileSync(path.join(runRoot, 'scratch', 'seat-wrappers', 'codex-chatgpt-builder.sh'), 'utf8');
    assert.match(builderWrapper, /export DF_SEAT_ROLE=builder/);
    const auditorWrapper = fs.readFileSync(path.join(runRoot, 'scratch', 'seat-wrappers', 'agy-auditor.sh'), 'utf8');
    assert.match(auditorWrapper, /export DF_SEAT_ROLE=spec-auditor/);
    assert.match(auditorWrapper, new RegExp(`\\.gemini-df-auditor-${runId}`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test('launch-factory-run.sh --spec-dir "" --track "" omits spec-dir and track from MCP args', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-empty-spec-dry-'));
  const runId = `test-emptyspec-${Date.now()}`;
  const runRoot = `/home/gru/Projects/Dark-Factory/runs/${runId}`;
  const proxyHome = path.join(tmpDir, 'codex-proxy');
  const chatgptHome = path.join(tmpDir, 'codex-chatgpt');
  const agyDir = path.join(tmpDir, 'gemini-builder');

  try {
    const out = execFileSync(
      LAUNCH_SCRIPT,
      [
        '--preset', '3-frontier',
        '--run-id', runId,
        '--track', '',
        '--spec-dir', '',
        '--codex-home', proxyHome,
        '--chatgpt-codex-home', chatgptHome,
        '--agy-gemini-dir', agyDir,
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    assert.match(out, /DRY_RUN_OK preset=3-frontier/);

    const codexCfg = fs.readFileSync(path.join(proxyHome, 'config.toml'), 'utf8');
    assert.match(codexCfg, /"--run-root"/);
    assert.doesNotMatch(codexCfg, /"--spec-dir"/);
    assert.doesNotMatch(codexCfg, /"--track"/);

    const agyCfg = JSON.parse(fs.readFileSync(path.join(agyDir, 'config', 'mcp_config.json'), 'utf8'));
    assert.ok(agyCfg.mcpServers.factory.args.includes('--run-root'));
    assert.ok(!agyCfg.mcpServers.factory.args.includes('--spec-dir'));
    assert.ok(!agyCfg.mcpServers.factory.args.includes('--track'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test('launch-factory-run.sh --preset 3-frontier-swapped --fresh-seat-homes isolates Builder on Codex and Spec-Auditor on Antigravity', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-3frontier-swap-'));
  const runId = `test-swapped-${Date.now()}`;
  const runRoot = `/home/gru/Projects/Dark-Factory/runs/${runId}`;

  try {
    const out = execFileSync(
      LAUNCH_SCRIPT,
      [
        '--preset', '3-frontier-swapped',
        '--run-id', runId,
        '--track', 'toy',
        '--fresh-seat-homes',
        '--seat-home-root', tmpDir,
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    assert.match(out, /DRY_RUN_OK preset=3-frontier-swapped/);

    const builderMandate = fs.readFileSync(path.join(runRoot, 'result', 'mandates', 'df14-builder.md'), 'utf8');
    const auditorMandate = fs.readFileSync(path.join(runRoot, 'result', 'mandates', 'df14-spec-auditor.md'), 'utf8');
    assert.match(builderMandate, /^Harness: Codex$/m);
    assert.match(builderMandate, /^Model: gpt-6\.3-astra$/m);
    assert.match(auditorMandate, /^Harness: Antigravity$/m);
    assert.match(auditorMandate, /^Model: gemini-4-neon-high$/m);

    // GEMINI.md goes to auditor workspace ONLY, never worktrees.
    assert.ok(fs.existsSync(path.join(runRoot, 'scratch', 'auditor', 'GEMINI.md')));
    assert.ok(!fs.existsSync(path.join(runRoot, 'scratch', 'worktrees', 'GEMINI.md')));

    const agyDir = path.join(tmpDir, `.gemini-df-auditor-${runId}`);
    const agyMcp = JSON.parse(fs.readFileSync(path.join(agyDir, 'config', 'mcp_config.json'), 'utf8'));
    assert.equal(agyMcp.mcpServers.factory.env.DF_SEAT_ROLE, 'spec-auditor');
    const agySettings = JSON.parse(fs.readFileSync(path.join(agyDir, 'antigravity-cli', 'settings.json'), 'utf8'));
    assert.equal(agySettings.model, 'Gemini 4 Neon (High)');
    assert.equal(agySettings.allowNonWorkspaceAccess, false);
    assert.ok(agySettings.trustedWorkspaces.every((w) => w.includes('/scratch/auditor')));
    assert.ok(!agySettings.trustedWorkspaces.some((w) => w.includes('worktrees') || w.includes('/result')));

    const chatgptHome = path.join(tmpDir, `.codex-df-chatgpt-${runId}`);
    if (fs.existsSync(path.join(chatgptHome, 'config.toml'))) {
      const codexCfg = fs.readFileSync(path.join(chatgptHome, 'config.toml'), 'utf8');
      assert.match(codexCfg, /^model = "gpt-6\.3-astra"$/m);
      assert.match(codexCfg, /^model_reasoning_effort = "high"$/m);
      assert.doesNotMatch(codexCfg, /shell_tool = false/);
      assert.match(codexCfg, /scratch\/worktrees/);
      assert.doesNotMatch(codexCfg, /scratch\/auditor/);
    }

    const builderWrapper = fs.readFileSync(path.join(runRoot, 'scratch', 'seat-wrappers', 'codex-chatgpt-builder.sh'), 'utf8');
    assert.match(builderWrapper, /export DF_SEAT_ROLE=builder/);
    const auditorWrapper = fs.readFileSync(path.join(runRoot, 'scratch', 'seat-wrappers', 'agy-auditor.sh'), 'utf8');
    assert.match(auditorWrapper, /export DF_SEAT_ROLE=spec-auditor/);
    assert.match(auditorWrapper, new RegExp(`\\.gemini-df-auditor-${runId}`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});
