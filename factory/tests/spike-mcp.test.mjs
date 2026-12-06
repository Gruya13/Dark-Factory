import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../spike/spike-mcp.mjs');

function createClient(cwd = path.dirname(SERVER_PATH)) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  let nextId = 1;
  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async function close() {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
  }

  return { request, notify, close };
}

test('spike-mcp handles initialize, tools/list, spike_ping, and spike_sleep', async () => {
  const testCwd = path.resolve(__dirname, '..');
  const client = createClient(testCwd);
  try {
    const initRes = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initRes.result.protocolVersion, '2024-11-05');
    assert.equal(initRes.result.serverInfo.name, 'dark-factory-spike');

    client.notify('notifications/initialized');

    const listRes = await client.request('tools/list');
    const names = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['spike_ping', 'spike_sleep']);

    const pingRes = await client.request('tools/call', {
      name: 'spike_ping',
      arguments: { message: 'hello-band' },
    });
    const pingPayload = JSON.parse(pingRes.result.content[0].text);
    assert.equal(pingPayload.ok, true);
    assert.equal(pingPayload.echo, 'hello-band');
    assert.equal(pingPayload.cwd, testCwd);
    assert.equal(typeof pingPayload.pid, 'number');

    const started = Date.now();
    const sleepRes = await client.request('tools/call', {
      name: 'spike_sleep',
      arguments: { seconds: 1 },
    });
    const elapsedMs = Date.now() - started;
    const sleepPayload = JSON.parse(sleepRes.result.content[0].text);
    assert.equal(sleepPayload.ok, true);
    assert.equal(sleepPayload.sleptSeconds, 1);
    assert.ok(elapsedMs >= 900, `Expected >=900ms sleep, got ${elapsedMs}ms`);
  } finally {
    await client.close();
  }
});
