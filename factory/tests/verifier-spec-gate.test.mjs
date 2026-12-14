import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TOOLS, handleToolCall, parseConfig } from '../src/dark-factory-mcp.mjs';
import { initRunDirectories } from '../src/stage-workspace.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeWritable(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.chmodSync(targetPath, 0o755);
    for (const entry of fs.readdirSync(targetPath)) {
      makeWritable(path.join(targetPath, entry));
    }
  } else if (stat.isFile()) {
    fs.chmodSync(targetPath, 0o644);
  }
}

function makeTempRun(prefix = 'df-spec-gate-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const runRoot = path.join(tmpDir, 'run');
  return { tmpDir, runRoot };
}

function roleCfg(base, role, extra = {}) {
  return { ...base, seatRole: role, ...extra };
}

async function callJson(toolName, args, config) {
  const res = await handleToolCall({ name: toolName, arguments: args }, config);
  return JSON.parse(res.content[0].text);
}

function validDockerfile() {
  return [
    'FROM python:3.12-alpine',
    'WORKDIR /app',
    'COPY server.py ./',
    'ENV PORT=8080',
    'EXPOSE 8080',
    'CMD ["python", "-u", "server.py"]',
    '',
  ].join('\n');
}

function validServerPy(stage = 1) {
  return [
    'import os',
    'from http.server import BaseHTTPRequestHandler, HTTPServer',
    'PORT = int(os.environ.get("PORT", "8080"))',
    'class H(BaseHTTPRequestHandler):',
    '    def do_GET(self):',
    '        if self.path == "/health":',
    '            self.send_response(200)',
    '            self.send_header("Content-Type", "application/json")',
    '            self.end_headers()',
    `            self.wfile.write(b'{"status":"ok","stage":${stage}}')`,
    '            return',
    '        self.send_response(404)',
    '        self.end_headers()',
    'if __name__ == "__main__":',
    '    HTTPServer(("0.0.0.0", PORT), H).serve_forever()',
    '',
  ].join('\n');
}

function validTestPy(stage = 1) {
  return [
    'import os, httpx',
    'BASE_URL = os.environ["BASE_URL"]',
    `def test_stage_${stage}_health():`,
    '    r = httpx.get(f"{BASE_URL}/health", timeout=2.0)',
    '    assert r.status_code == 200',
    '    assert r.json()["status"] == "ok"',
    `def test_stage_${stage}_not_found():`,
    '    r = httpx.get(f"{BASE_URL}/missing", timeout=2.0)',
    '    assert r.status_code == 404',
    '',
  ].join('\n');
}

function okGateRunner(stage = 1, counter = null) {
  return async () => {
    if (counter) counter.calls += 1;
    return {
      ok: true,
      resultCode: 'PASS',
      stage,
      networkIsolated: true,
      healthReadyMs: 50,
      suites: Array.from({ length: stage }, (_, idx) => ({
        stage: idx + 1,
        passed: true,
        exitCode: 0,
        durationMs: 25,
        timedOut: false,
      })),
      containerLogs: '',
      failurePhase: null,
      error: null,
    };
  };
}

function readJsonLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test('parseConfig supports --require-verifier-spec-read and DF_REQUIRE_VERIFIER_SPEC_READ=1 with default false', () => {
  const defCfg = parseConfig([], {});
  assert.equal(defCfg.requireVerifierSpecRead, false);

  const cliCfg = parseConfig(['--require-verifier-spec-read'], {});
  assert.equal(cliCfg.requireVerifierSpecRead, true);

  const envCfg = parseConfig([], { DF_REQUIRE_VERIFIER_SPEC_READ: '1' });
  assert.equal(envCfg.requireVerifierSpecRead, true);

  const verifyTool = TOOLS.find((t) => t.name === 'dfmcp_verify');
  assert.ok(verifyTool);
  assert.equal(verifyTool.inputSchema.properties.spec_received_sha256.type, 'string');
  assert.equal(verifyTool.inputSchema.required.includes('spec_received_sha256'), false);
});

test('verifier spec gate enforces full paginated read, rejects skipped/partial reads and digest mismatches, and passes after full read', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-gate-enforce-');
  const longSpec = [
    '# Stage 1 Specification',
    ...Array.from({ length: 120 }, (_, i) => `Requirement ${i + 1}: GET /health must return HTTP 200 with JSON status=ok.`),
  ].join('\n');
  const specSha = sha256(longSpec);
  const totalChars = Array.from(longSpec).length;
  assert.ok(totalChars > 4000, `Expected spec > 4000 chars, got ${totalChars}`);

  try {
    const baseCfg = parseConfig([
      '--run-root', runRoot,
      '--strict-roles',
      '--allow-inline-spec',
      '--require-verifier-spec-read',
    ], {});
    assert.equal(baseCfg.requireVerifierSpecRead, true);

    const coord = roleCfg(baseCfg, 'coordinator');
    const builder = roleCfg(baseCfg, 'builder');
    const auditor = roleCfg(baseCfg, 'spec-auditor');
    const gateCounter = { calls: 0 };
    const verifier = roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(1, gateCounter) });

    const prep = await callJson('dfmcp_prepare', { stage: 1, spec_text: longSpec }, coord);
    assert.equal(prep.ok, true);

    assert.equal((await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: validDockerfile() }, builder)).ok, true);
    assert.equal((await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Stage 1\npython -u server.py\n' }, builder)).ok, true);
    assert.equal((await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy(1) }, builder)).ok, true);
    const committed = await callJson('dfmcp_commit', { stage: 1, summary: 'Stage 1 service' }, builder);
    assert.equal(committed.ok, true);

    assert.equal((await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy(1) }, auditor)).ok, true);
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 1 }, auditor);
    assert.equal(reg.ok, true);

    const dirs = initRunDirectories({ runRoot });
    const stateFile = path.join(dirs.scratchDir, 'stage-1-state.json');
    const eventsFile = path.join(dirs.scratchDir, 'events.jsonl');

    // Before reading spec: status reports verifier_spec_reviewed=false.
    const stInitial = await callJson('dfmcp_status', { stage: 1 }, verifier);
    assert.equal(stInitial.readiness.ready_to_verify, true);
    assert.equal(stInitial.readiness.verifier_spec_reviewed, false);

    // Attempt verify before reading spec -> SPEC_NOT_REVIEWED without Docker or FSM mutation.
    const stateBefore = fs.readFileSync(stateFile, 'utf8');
    const eventsCountBefore = readJsonLines(eventsFile).length;

    const unreadRes = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: committed.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
    }, verifier);
    assert.equal(unreadRes.ok, false);
    assert.equal(unreadRes.code, 'SPEC_NOT_REVIEWED');
    assert.equal(unreadRes.expected_spec_sha256, specSha);
    assert.match(unreadRes.next_action, /dfmcp_read_spec/);
    assert.match(unreadRes.next_action, new RegExp(specSha));
    assert.equal(gateCounter.calls, 0);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBefore);
    assert.equal(readJsonLines(eventsFile).length, eventsCountBefore);

    // Skipping chunk 0 (reading tail directly) must NOT satisfy spec review.
    const skipZero = await callJson('dfmcp_read_spec', { stage: 1, offset: 3000, limit: 20000 }, verifier);
    assert.equal(skipZero.ok, true);
    assert.equal(skipZero.has_more, false);
    const specReadPath = path.join(dirs.scratchDir, 'spec-reads', 'stage-1.json');
    const skipRecord = JSON.parse(fs.readFileSync(specReadPath, 'utf8'));
    assert.equal(skipRecord.started_from_zero, false);
    assert.equal(skipRecord.max_offset_read, 0);
    assert.equal(skipRecord.verifier_read_complete, false);

    const afterSkipZero = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: committed.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
    }, verifier);
    assert.equal(afterSkipZero.ok, false);
    assert.equal(afterSkipZero.code, 'SPEC_NOT_REVIEWED');
    assert.equal(gateCounter.calls, 0);

    // Partial read from offset 0 (has_more: true) must leave verifier_spec_reviewed=false.
    const page1 = await callJson('dfmcp_read_spec', { stage: 1, offset: 0, limit: 2000 }, verifier);
    assert.equal(page1.ok, true);
    assert.equal(page1.has_more, true);
    assert.equal(page1.next_offset, 2000);
    assert.equal((await callJson('dfmcp_status', { stage: 1 }, verifier)).readiness.verifier_spec_reviewed, false);

    // Skipping middle chunk (2000..4000) directly to tail must NOT advance max_offset_read.
    const skipMiddle = await callJson('dfmcp_read_spec', { stage: 1, offset: 4000, limit: 20000 }, verifier);
    assert.equal(skipMiddle.ok, true);
    assert.equal(skipMiddle.has_more, false);
    const skipMiddleRecord = JSON.parse(fs.readFileSync(specReadPath, 'utf8'));
    assert.equal(skipMiddleRecord.started_from_zero, true);
    assert.equal(skipMiddleRecord.max_offset_read, 2000);
    assert.equal(skipMiddleRecord.verifier_read_complete, false);

    const afterPartial = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: committed.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
    }, verifier);
    assert.equal(afterPartial.ok, false);
    assert.equal(afterPartial.code, 'SPEC_NOT_REVIEWED');
    assert.equal(gateCounter.calls, 0);

    // Wrong spec_received_sha256 returns SPEC_DIGEST_MISMATCH before Docker or FSM mutation.
    const mismatchRes = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: committed.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
      spec_received_sha256: '0'.repeat(64),
    }, verifier);
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.code, 'SPEC_DIGEST_MISMATCH');
    assert.equal(mismatchRes.provided_spec_received_sha256, '0'.repeat(64));
    assert.equal(mismatchRes.expected_spec_sha256, specSha);
    assert.equal(gateCounter.calls, 0);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBefore);

    // Empty spec_received_sha256 fails argument validation.
    await assert.rejects(
      () => handleToolCall({
        name: 'dfmcp_verify',
        arguments: {
          stage: 1,
          commit_sha: committed.commit_sha,
          spec_received_sha256: '   ',
        },
      }, verifier),
      /spec_received_sha256 must be a non-empty string/,
    );

    // Complete contiguous pagination from offset 2000 to end.
    let nextOffset = page1.next_offset;
    while (nextOffset !== null) {
      const page = await callJson('dfmcp_read_spec', { stage: 1, offset: nextOffset, limit: 2000 }, verifier);
      assert.equal(page.ok, true);
      nextOffset = page.has_more ? page.next_offset : null;
    }

    const doneRecord = JSON.parse(fs.readFileSync(specReadPath, 'utf8'));
    assert.equal(doneRecord.stage, 1);
    assert.equal(doneRecord.spec_sha256, specSha);
    assert.equal(doneRecord.total_chars, totalChars);
    assert.equal(doneRecord.started_from_zero, true);
    assert.equal(doneRecord.max_offset_read, totalChars);
    assert.equal(doneRecord.verifier_read_complete, true);
    assert.ok(typeof doneRecord.updated_at === 'string' && doneRecord.updated_at.length > 0);

    // Status now reports verifier_spec_reviewed=true.
    const stReviewed = await callJson('dfmcp_status', { stage: 1 }, verifier);
    assert.equal(stReviewed.readiness.verifier_spec_reviewed, true);

    // Re-reading an earlier slice must preserve verifier_read_complete=true.
    const recheck = await callJson('dfmcp_read_spec', { stage: 1, offset: 0, limit: 200 }, verifier);
    assert.equal(recheck.has_more, true);
    assert.equal((await callJson('dfmcp_status', { stage: 1 }, verifier)).readiness.verifier_spec_reviewed, true);

    // FSM state remained untouched throughout all gate rejections.
    assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBefore);

    // Now dfmcp_verify with matching spec_received_sha256 executes and PASSes.
    const passRes = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: committed.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
      spec_received_sha256: specSha,
    }, verifier);
    assert.equal(passRes.ok, true);
    assert.equal(passRes.result_code, 'PASS');
    assert.equal(gateCounter.calls, 1);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('verifier spec gate defaults to off unless --require-verifier-spec-read is enabled', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-gate-default-');
  const specText = '# Stage 1\nGET /health returns 200.\n';
  try {
    const baseCfg = parseConfig(['--run-root', runRoot, '--strict-roles', '--allow-inline-spec'], {});
    assert.equal(baseCfg.requireVerifierSpecRead, false);

    const coord = roleCfg(baseCfg, 'coordinator');
    const builder = roleCfg(baseCfg, 'builder');
    const auditor = roleCfg(baseCfg, 'spec-auditor');
    const gateCounter = { calls: 0 };
    const verifier = roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(1, gateCounter) });

    await callJson('dfmcp_prepare', { stage: 1, spec_text: specText }, coord);
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: validDockerfile() }, builder);
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Stage 1\npython -u server.py\n' }, builder);
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy(1) }, builder);
    const committed = await callJson('dfmcp_commit', { stage: 1, summary: 'Stage 1' }, builder);

    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy(1) }, auditor);
    const reg = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 1 }, auditor);

    // Wrong spec_received_sha256 is still rejected even when requireVerifierSpecRead is false.
    const badDigest = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: committed.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
      spec_received_sha256: 'bad-digest',
    }, verifier);
    assert.equal(badDigest.ok, false);
    assert.equal(badDigest.code, 'SPEC_DIGEST_MISMATCH');
    assert.equal(gateCounter.calls, 0);

    // Without --require-verifier-spec-read and without spec_received_sha256, verify proceeds.
    const passRes = await callJson('dfmcp_verify', {
      stage: 1,
      commit_sha: committed.commit_sha,
      spec_tests_sha256: reg.spec_tests_sha256,
    }, verifier);
    assert.equal(passRes.ok, true);
    assert.equal(passRes.result_code, 'PASS');
    assert.equal(gateCounter.calls, 1);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dfmcp_commit surfaces hygiene_warnings and appends HYGIENE_WARNINGS to next_action on stale Stage 1 RUN.md in Stage 2', async () => {
  const { tmpDir, runRoot } = makeTempRun('df-commit-warn-');
  try {
    const baseCfg = parseConfig(['--run-root', runRoot, '--strict-roles', '--allow-inline-spec'], {});
    const coord = roleCfg(baseCfg, 'coordinator');
    const builder = roleCfg(baseCfg, 'builder');
    const auditor = roleCfg(baseCfg, 'spec-auditor');
    const verifier = roleCfg(baseCfg, 'verifier', { _isolatedGateRunner: okGateRunner(1) });

    // Complete and seal Stage 1.
    await callJson('dfmcp_prepare', { stage: 1, spec_text: '# Stage 1\nHealth endpoint.\n' }, coord);
    await callJson('dfmcp_write_file', { stage: 1, path: 'Dockerfile', content: validDockerfile() }, builder);
    await callJson('dfmcp_write_file', { stage: 1, path: 'RUN.md', content: '# Stage 1\npython -u server.py\n' }, builder);
    await callJson('dfmcp_write_file', { stage: 1, path: 'server.py', content: validServerPy(1) }, builder);
    const c1 = await callJson('dfmcp_commit', { stage: 1, summary: 'Stage 1' }, builder);
    assert.equal(c1.ok, true);
    assert.equal(c1.hygiene_warnings, undefined);

    await callJson('dfmcp_write_file', { stage: 1, path: 'test_stage_1.py', content: validTestPy(1) }, auditor);
    const r1 = await callJson('dfmcp_register_tests', { stage: 1, clauses_count: 1 }, auditor);
    const v1 = await callJson('dfmcp_verify', { stage: 1, commit_sha: c1.commit_sha, spec_tests_sha256: r1.spec_tests_sha256 }, verifier);
    assert.equal(v1.ok, true);
    const s1 = await callJson('dfmcp_seal', { stage: 1, commit_sha: c1.commit_sha, spec_tests_sha256: r1.spec_tests_sha256 }, verifier);
    assert.equal(s1.ok, true);

    // Prepare Stage 2 and commit with RUN.md still referencing Stage 1.
    await callJson('dfmcp_prepare', { stage: 2, spec_text: '# Stage 2\nExtended health endpoint.\n' }, coord);
    await callJson('dfmcp_write_file', { stage: 2, path: 'Dockerfile', content: validDockerfile() }, builder);
    await callJson('dfmcp_write_file', { stage: 2, path: 'RUN.md', content: '# Stage 1\npython -u server.py\n' }, builder);
    await callJson('dfmcp_write_file', { stage: 2, path: 'server.py', content: validServerPy(2) }, builder);

    const c2Warn = await callJson('dfmcp_commit', { stage: 2, summary: 'Stage 2 initial' }, builder);
    assert.equal(c2Warn.ok, true);
    assert.ok(Array.isArray(c2Warn.hygiene_warnings) && c2Warn.hygiene_warnings.length > 0);
    assert.match(c2Warn.hygiene_warnings[0], /RUN\.md references Stage 1 instead of Stage 2/);
    assert.match(c2Warn.next_action, /HYGIENE_WARNINGS:.*RUN\.md references Stage 1 instead of Stage 2/);

    // Updating RUN.md to Stage 2 removes hygiene_warnings on the next commit.
    await callJson('dfmcp_write_file', { stage: 2, path: 'RUN.md', content: '# Stage 2\npython -u server.py\n' }, builder);
    const c2Clean = await callJson('dfmcp_commit', { stage: 2, summary: 'Stage 2 RUN.md updated' }, builder);
    assert.equal(c2Clean.ok, true);
    assert.equal(c2Clean.hygiene_warnings, undefined);
    assert.doesNotMatch(c2Clean.next_action, /HYGIENE_WARNINGS:/);
  } finally {
    makeWritable(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
