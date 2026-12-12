import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectDashboardSnapshot, formatDashboard } from '../src/dashboard.mjs';
import { replayEventLog } from '../src/event-log.mjs';
import { runReplayCli } from '../src/event-replay.mjs';
import { collectRunMetrics } from '../src/metrics-collector.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/dark-factory-mcp.mjs');

function createRoleClient(runRoot, seatRole) {
  const child = spawn(process.execPath, [SERVER_PATH, '--run-root', runRoot], {
    env: { ...process.env, DF_SEAT_ROLE: seatRole },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = Buffer.alloc(0);
  const pending = new Map();
  child.stdout.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      const line = buf.subarray(0, nl).toString('utf8').trim();
      buf = buf.subarray(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const r = pending.get(msg.id);
      if (r) {
        pending.delete(msg.id);
        r(msg);
      }
    }
  });
  let nextId = 1;
  async function init() {
    const id = nextId++;
    const p = new Promise((res) => pending.set(id, res));
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: seatRole, version: '1.0' } },
    }) + '\n');
    await p;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
  }
  function callTool(name, args = {}, timeoutMs = 120_000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${name} (${seatRole})`));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(JSON.parse(msg.result.content[0].text));
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    });
  }
  async function close() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((r) => {
      child.once('exit', r);
      try { child.stdin.end(); } catch {}
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGTERM'); } catch {}
        }
        r();
      }, 2000).unref();
    });
  }
  return { init, callTool, close };
}

test('complete 4-stage integration test with independent MCP seats, cumulative suites, replay, metrics, and dashboard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-4stage-'));
  const runRoot = path.join(tmpDir, 'run');
  const coord = createRoleClient(runRoot, 'coordinator');
  const builder = createRoleClient(runRoot, 'builder');
  const auditor = createRoleClient(runRoot, 'spec-auditor');
  const verifier = createRoleClient(runRoot, 'verifier');

  try {
    await Promise.all([coord.init(), builder.init(), auditor.init(), verifier.init()]);

    for (let stage = 1; stage <= 4; stage += 1) {
      const prep = await coord.callTool('dfmcp_prepare', {
        stage,
        spec_text: `# Generic Service Stage ${stage}\nGET /health -> 200\nGET /stage -> {"stage": ${stage}}\n`,
      });
      assert.equal(prep.ok, true);

      await builder.callTool('dfmcp_write_file', {
        stage,
        path: 'Dockerfile',
        content: 'FROM python:3.12-alpine\nWORKDIR /app\nCOPY . .\nENV PORT=8080\nEXPOSE 8080\nCMD ["python", "-u", "server.py"]\n',
      });
      await builder.callTool('dfmcp_write_file', {
        stage,
        path: 'RUN.md',
        content: `# Stage ${stage}\npython -u server.py\n`,
      });
      await builder.callTool('dfmcp_write_file', {
        stage,
        path: 'server.py',
        content: [
          'import json, os, threading',
          'from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer',
          'LOCK = threading.Lock()',
          'COUNTER = {"hits": 0}',
          'class H(BaseHTTPRequestHandler):',
          '    def log_message(self, *args): pass',
          '    def do_GET(self):',
          '        with LOCK:',
          '            COUNTER["hits"] += 1',
          '        if self.path == "/health":',
          '            body = json.dumps({"status": "ok"}).encode()',
          '        elif self.path == "/stage":',
          `            body = json.dumps({"stage": ${stage}, "max_supported": ${stage}}).encode()`,
          '        elif self.path == "/hits":',
          '            with LOCK:',
          '                body = json.dumps({"hits": COUNTER["hits"]}).encode()',
          '        else:',
          '            self.send_response(404); self.end_headers(); return',
          '        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)',
          'ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), H).serve_forever()',
          '',
        ].join('\n'),
      });

      await auditor.callTool('dfmcp_write_file', {
        stage,
        path: `test_stage_${stage}.py`,
        content: [
          'import os, httpx',
          'from concurrent.futures import ThreadPoolExecutor',
          'BASE = os.environ["BASE_URL"]',
          `def test_stage_${stage}_health():`,
          '    r = httpx.get(f"{BASE}/health", timeout=2.0)',
          '    assert r.status_code == 200 and r.json()["status"] == "ok"',
          `def test_stage_${stage}_contract():`,
          '    r = httpx.get(f"{BASE}/stage", timeout=2.0)',
          '    assert r.status_code == 200',
          `    assert r.json()["stage"] >= ${stage}`,
          `def test_stage_${stage}_concurrency():`,
          '    with ThreadPoolExecutor(max_workers=8) as ex:',
          '        codes = list(ex.map(lambda _: httpx.get(f"{BASE}/hits", timeout=2.0).status_code, range(16)))',
          '    assert all(c == 200 for c in codes)',
          '',
        ].join('\n'),
      });

      // Alternate commit-first and tests-first across stages cleanly.
      let cRes;
      let tRes;
      if (stage % 2 === 1) {
        cRes = await builder.callTool('dfmcp_commit', { stage, summary: `Stage ${stage} impl` });
        tRes = await auditor.callTool('dfmcp_register_tests', { stage, clauses_count: stage * 2 });
      } else {
        tRes = await auditor.callTool('dfmcp_register_tests', { stage, clauses_count: stage * 2 });
        cRes = await builder.callTool('dfmcp_commit', { stage, summary: `Stage ${stage} impl` });
      }
      assert.equal(cRes.ok, true);
      assert.equal(tRes.ok, true);

      const vRes = await verifier.callTool('dfmcp_verify', {
        stage,
        commit_sha: cRes.commit_sha,
        spec_tests_sha256: tRes.spec_tests_sha256,
      });
      assert.equal(vRes.ok, true, `Stage ${stage} verify failed: ${JSON.stringify(vRes)}`);
      assert.equal(vRes.suites.length, stage);

      const sRes = await verifier.callTool('dfmcp_seal', {
        stage,
        commit_sha: cRes.commit_sha,
        spec_tests_sha256: tRes.spec_tests_sha256,
      });
      assert.equal(sRes.ok, true);
      assert.equal(sRes.tag, `stage-${stage}-green`);
    }

    const tags = execFileSync('git', ['-C', path.join(runRoot, 'result'), 'tag', '-l'], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .sort();
    assert.deepEqual(tags, ['stage-1-green', 'stage-2-green', 'stage-3-green', 'stage-4-green']);

    const scratchDir = path.join(runRoot, 'scratch');
    const replay = replayEventLog({ eventsPath: path.join(scratchDir, 'events.jsonl'), strict: true });
    assert.equal(replay.ok, true);
    assert.equal(replay.metrics.sealedStages, 4);
    assert.equal(runReplayCli(['--run-root', runRoot, '--strict', '--compare-state']), 0);

    const { metrics } = collectRunMetrics({ scratchDir });
    assert.equal(metrics.stagesPassed, 4);
    assert.equal(metrics.actualVerificationAttempts, 4);
    assert.equal(metrics.confirmedFailures, 0);

    const snap = collectDashboardSnapshot(runRoot);
    assert.equal(snap.sealed_count, 4);
    assert.match(formatDashboard(snap), /Sealed: 4\/4/);
  } finally {
    await Promise.all([coord.close(), builder.close(), auditor.close(), verifier.close()]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('independent concurrency stress test across parallel MCP processes causes zero lost updates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-stress-'));
  const runRoot = path.join(tmpDir, 'run');
  const coord = createRoleClient(runRoot, 'coordinator');
  const builders = [createRoleClient(runRoot, 'builder'), createRoleClient(runRoot, 'builder')];
  const auditor = createRoleClient(runRoot, 'spec-auditor');

  try {
    await Promise.all([coord.init(), auditor.init(), ...builders.map((b) => b.init())]);
    await coord.callTool('dfmcp_prepare', { stage: 1, spec_text: '# Stress Spec\nGET /health -> 200\n' });

    await builders[0].callTool('dfmcp_write_file', {
      stage: 1,
      path: 'Dockerfile',
      content: 'FROM python:3.12-alpine\nWORKDIR /app\nCOPY . .\nENV PORT=8080\nCMD ["python","-u","server.py"]\n',
    });
    await builders[0].callTool('dfmcp_write_file', {
      stage: 1,
      path: 'RUN.md',
      content: '# Stress\n',
    });
    await Promise.all([
      builders[0].callTool('dfmcp_write_file', { stage: 1, path: 'a.py', content: 'import os\nPORT=8080\n# /health\n' }),
      builders[1].callTool('dfmcp_write_file', { stage: 1, path: 'b.py', content: 'import os\nPORT=8080\n# /health\n' }),
      builders[0].callTool('dfmcp_write_file', { stage: 1, path: 'server.py', content: 'import os\nPORT=8080\n# /health\n' }),
      auditor.callTool('dfmcp_write_file', {
        stage: 1,
        path: 'test_stage_1.py',
        content: 'import os\ndef test_a():\n    assert os.environ.get("BASE_URL") is not None\n    assert 1 == 1\ndef test_b():\n    assert 2 == 2\n',
      }),
    ]);

    const [cA, cB, rA, rB] = await Promise.all([
      builders[0].callTool('dfmcp_commit', { stage: 1, summary: 'stress a' }),
      builders[1].callTool('dfmcp_commit', { stage: 1, summary: 'stress b' }),
      auditor.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 }),
      auditor.callTool('dfmcp_register_tests', { stage: 1, clauses_count: 2 }),
    ]);

    assert.equal(cA.ok, true);
    assert.equal(cB.ok, true);
    assert.equal(rA.ok, true);
    assert.equal(rB.ok, true);

    const st = await coord.callTool('dfmcp_status', { stage: 1 });
    assert.equal(st.payload ? st.payload.current_state : st.current_state, 'READY');
    assert.equal(runReplayCli(['--run-root', runRoot, '--strict', '--compare-state']), 0);
  } finally {
    await Promise.all([coord.close(), auditor.close(), ...builders.map((b) => b.close())]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('synthetic persistence test: forced SIGKILL termination and container replacement with same /data volume preserves state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-persist-'));
  const dataDir = path.join(tmpDir, 'data');
  const appDir = path.join(tmpDir, 'app');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });

  fs.writeFileSync(
    path.join(appDir, 'server.py'),
    [
      'import json, os, sqlite3',
      'from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer',
      'DB = os.path.join(os.environ.get("DATA_DIR", "/data"), "records.db")',
      'os.makedirs(os.path.dirname(DB), exist_ok=True)',
      'conn = sqlite3.connect(DB, isolation_level=None, check_same_thread=False)',
      'conn.execute("PRAGMA journal_mode=WAL;")',
      'conn.execute("PRAGMA synchronous=NORMAL;")',
      'conn.execute("CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)")',
      'class H(BaseHTTPRequestHandler):',
      '    def log_message(self, *args): pass',
      '    def do_GET(self):',
      '        if self.path == "/health":',
      '            body = json.dumps({"status": "ok"}).encode()',
      '        elif self.path == "/records":',
      '            rows = [{"id": r[0], "name": r[1]} for r in conn.execute("SELECT id, name FROM records ORDER BY id").fetchall()]',
      '            body = json.dumps({"records": rows}).encode()',
      '        else:',
      '            self.send_response(404); self.end_headers(); return',
      '        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)',
      '    def do_POST(self):',
      '        if self.path == "/records":',
      '            length = int(self.headers.get("Content-Length", "0"))',
      '            payload = json.loads(self.rfile.read(length) or b"{}")',
      '            cur = conn.execute("INSERT INTO records(name) VALUES (?)", (payload["name"],))',
      '            body = json.dumps({"id": cur.lastrowid, "name": payload["name"]}).encode()',
      '            self.send_response(201); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)',
      '            return',
      '        self.send_response(404); self.end_headers()',
      'ThreadingHTTPServer(("0.0.0.0", 8080), H).serve_forever()',
      '',
    ].join('\n'),
  );

  const suffix = `${Date.now()}-${process.pid}`;
  const c1 = `df-persist-c1-${suffix}`;
  const c2 = `df-persist-c2-${suffix}`;
  let port1;
  let port2;

  async function waitHealthy(port) {
    for (let i = 0; i < 40; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) return;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Container on port ${port} failed to become healthy`);
  }

  try {
    execFileSync('docker', [
      'run', '-d', '--name', c1,
      '-p', '127.0.0.1::8080',
      '-v', `${appDir}:/app:ro`,
      '-v', `${dataDir}:/data`,
      '-w', '/app',
      'python:3.12-alpine',
      'python', '-u', 'server.py',
    ], { encoding: 'utf8' });
    port1 = execFileSync('docker', ['port', c1, '8080/tcp'], { encoding: 'utf8' }).trim().split(':').pop();
    await waitHealthy(port1);

    const r1 = await fetch(`http://127.0.0.1:${port1}/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'alpha' }),
    });
    assert.equal(r1.status, 201);
    const r2 = await fetch(`http://127.0.0.1:${port1}/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'beta' }),
    });
    assert.equal(r2.status, 201);

    // Force-kill with SIGKILL and remove container.
    execFileSync('docker', ['kill', '-s', 'SIGKILL', c1]);
    execFileSync('docker', ['rm', '-f', c1]);

    // Start replacement container using exact same /data directory.
    execFileSync('docker', [
      'run', '-d', '--name', c2,
      '-p', '127.0.0.1::8080',
      '-v', `${appDir}:/app:ro`,
      '-v', `${dataDir}:/data`,
      '-w', '/app',
      'python:3.12-alpine',
      'python', '-u', 'server.py',
    ], { encoding: 'utf8' });
    port2 = execFileSync('docker', ['port', c2, '8080/tcp'], { encoding: 'utf8' }).trim().split(':').pop();
    await waitHealthy(port2);

    const listRes = await fetch(`http://127.0.0.1:${port2}/records`);
    assert.equal(listRes.status, 200);
    const data = await listRes.json();
    assert.deepEqual(data.records, [
      { id: 1, name: 'alpha' },
      { id: 2, name: 'beta' },
    ]);

    const r3 = await fetch(`http://127.0.0.1:${port2}/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'gamma' }),
    });
    const d3 = await r3.json();
    assert.equal(d3.id, 3);
  } finally {
    try { execFileSync('docker', ['rm', '-f', c1], { stdio: 'ignore' }); } catch {}
    try { execFileSync('docker', ['rm', '-f', c2], { stdio: 'ignore' }); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
