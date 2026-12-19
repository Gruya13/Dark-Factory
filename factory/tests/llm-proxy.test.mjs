import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  translateResponsesRequestToChat,
  translateChatCompletionToResponsesObject,
  formatResponsesSseStream,
  createLlmProxyServer,
  buildUsageJsonFromLogs,
  parseChatSseToCompletion,
} from '../src/llm-proxy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const SPIKE_MCP_PATH = path.resolve(__dirname, '../spike/spike-mcp.mjs');
const HARNESS_ROOT = path.join(REPO_ROOT, 'arena/tlv-buildathon-2026');
const HARNESS_PYTHON = path.join(HARNESS_ROOT, '.venv', 'bin', 'python');

function startMockServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}/v1`,
        close: () => new Promise((r) => {
          server.close(() => r());
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
        }),
      });
    });
  });
}

function readReqJson(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => resolve(JSON.parse(body || '{}')));
  });
}

test('translateResponsesRequestToChat converts developer->system, flattens namespaces, groups tool calls, and restores namespaces', () => {
  const chatReq = translateResponsesRequestToChat(
    {
      model: 'qwen2.5-coder-14b',
      instructions: 'Be concise.',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'System policy' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect files' }] },
        { type: 'reasoning', id: 'rs_1', summary: [] },
        { type: 'function_call', call_id: 'c1', name: 'read_a', arguments: '{"p":"a"}' },
        { type: 'function_call', call_id: 'c2', namespace: 'mcp__factory', name: 'spike_ping', arguments: '{"message":"hi"}' },
        { type: 'function_call_output', call_id: 'c1', output: 'A' },
        { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_text', text: '{"ok":true}' }] },
      ],
      tools: [
        { type: 'local_shell' },
        { type: 'function', name: 'read_a', description: 'Read A', strict: true, parameters: { type: 'object' } },
        {
          type: 'namespace',
          name: 'multi_agent_v1',
          tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object' } }],
        },
        {
          type: 'namespace',
          name: 'mcp__factory',
          tools: [{ type: 'function', name: 'spike_ping', description: 'Ping', strict: false, parameters: { type: 'object' } }],
        },
      ],
      max_output_tokens: 512,
    },
    'Qwen/Qwen2.5-Coder-14B-Instruct-AWQ',
    { excludeToolNamespaces: ['multi_agent_v1'] },
  );

  assert.equal(chatReq.model, 'Qwen/Qwen2.5-Coder-14B-Instruct-AWQ');
  assert.equal(chatReq.max_tokens, 512);
  assert.equal(chatReq.messages[0].role, 'system');
  assert.equal(chatReq.messages[0].content, 'Be concise.');
  assert.equal(chatReq.messages[1].role, 'system');
  assert.equal(chatReq.messages[1].content, 'System policy');
  assert.equal(chatReq.messages[2].role, 'user');
  // Parallel function_call items grouped into one assistant message with flattened namespace.
  assert.equal(chatReq.messages[3].role, 'assistant');
  assert.equal(chatReq.messages[3].tool_calls.length, 2);
  assert.equal(chatReq.messages[3].tool_calls[1].function.name, 'mcp__factory___spike_ping');
  assert.equal(chatReq.messages[4].role, 'tool');
  assert.equal(chatReq.messages[5].role, 'tool');
  assert.equal(chatReq.messages[5].content, '{"ok":true}');
  // Non-function tool, excluded namespace & `strict` removed; mcp__factory flattened.
  assert.deepEqual(chatReq.tools.map((t) => t.function.name), ['read_a', 'mcp__factory___spike_ping']);
  assert.equal('strict' in chatReq.tools[0], false);

  const respObj = translateChatCompletionToResponsesObject(
    {
      id: 'chatcmpl-1',
      model: 'Qwen/Qwen2.5-Coder-14B-Instruct-AWQ',
      choices: [{
        message: {
          role: 'assistant',
          content: 'Done',
          tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'mcp__factory___spike_ping', arguments: '{"message":"ok"}' } }],
        },
      }],
      usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens: 15, total_tokens: 115 },
    },
    'qwen2.5-coder-14b',
  );
  assert.equal(respObj.model, 'qwen2.5-coder-14b');
  assert.equal(respObj.usage.input_tokens_details.cached_tokens, 20);
  assert.equal(respObj.output[1].namespace, 'mcp__factory');
  assert.equal(respObj.output[1].name, 'spike_ping');
  const sse = formatResponsesSseStream(respObj);
  assert.match(sse, /event: response\.created/);
  assert.match(sse, /"namespace":"mcp__factory"/);
  assert.match(sse, /event: response\.completed/);

  // Verify stripNamespacePrefix + compactSystemPrompt + stripSystemBlocks + excludeTools.
  const nsMap = new Map();
  const compactReq = translateResponsesRequestToChat(
    {
      model: 'qwen2.5-7b',
      instructions: 'Huge 9k OpenAI system prompt...',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are a coding agent running in the Codex CLI... Preamble: bloat' }] },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<skills_instructions>bloat</skills_instructions>\nSeat policy' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Go' }] },
      ],
      tools: [
        { type: 'function', name: 'jam_ask_user', parameters: { type: 'object' } },
        {
          type: 'namespace',
          name: 'mcp__factory',
          tools: [{ type: 'function', name: 'dfmcp_prepare', parameters: { type: 'object' } }],
        },
      ],
    },
    'qwen2.5-7b',
    {
      stripSystemBlocks: true,
      stripNamespacePrefix: true,
      compactSystemPrompt: 'Compact system.',
      excludeTools: ['jam_ask_user'],
      namespaceMapOut: nsMap,
    },
  );
  assert.equal(compactReq.messages[0].content, 'Compact system.');
  assert.equal(compactReq.messages[1].content, 'Seat policy');
  assert.deepEqual(compactReq.tools.map((t) => t.function.name), ['dfmcp_prepare']);
  assert.equal(nsMap.get('dfmcp_prepare'), 'mcp__factory');
  const restored = translateChatCompletionToResponsesObject(
    {
      id: 'c2',
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'dfmcp_prepare', arguments: '{"stage":1}' } }] } }],
    },
    'qwen2.5-7b',
    { namespaceMap: nsMap },
  );
  assert.equal(restored.output[0].namespace, 'mcp__factory');
  assert.equal(restored.output[0].name, 'dfmcp_prepare');
});

test('proxy retries 503, fails over to fallback, supports hot-reloaded upstreams.json, and passes harness usage.review', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-proxy-failover-'));
  const usageLogPath = path.join(tmpDir, 'llm-usage.jsonl');
  const configPath = path.join(tmpDir, 'upstreams.json');
  const usageJsonPath = path.join(tmpDir, 'usage.json');

  let primaryHits = 0;
  let hotPrimaryHits = 0;

  const deadPrimary = await startMockServer((_req, res) => {
    primaryHits += 1;
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'temporary overload' }));
  });

  const fallbackSrv = await startMockServer(async (req, res) => {
    const reqJson = await readReqJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'fb-1',
      model: reqJson.model,
      choices: [{ message: { role: 'assistant', content: 'FROM_FALLBACK' } }],
      usage: { prompt_tokens: 50, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 8, total_tokens: 58 },
    }));
  });

  const hotPrimary = await startMockServer(async (req, res) => {
    hotPrimaryHits += 1;
    const reqJson = await readReqJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'hot-1',
      model: reqJson.model,
      choices: [{ message: { role: 'assistant', content: 'FROM_HOT_PRIMARY' } }],
      usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
    }));
  });

  fs.writeFileSync(
    configPath,
    JSON.stringify({
      models: {
        'qwen2.5-coder-14b': {
          primary: { baseUrl: deadPrimary.url, model: 'Qwen/Primary-14B', wire: 'chat', maxRetries: 1, retryBaseMs: 10 },
          fallback: { baseUrl: fallbackSrv.url, model: 'qwen/fallback-14b', wire: 'chat', maxRetries: 0 },
        },
      },
    }),
  );

  const proxy = createLlmProxyServer({ configPath, usageLogPath, port: 0 });
  const proxyPort = await proxy.start();

  try {
    const r1 = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen2.5-coder-14b', stream: false, input: 'hi' }),
    });
    assert.equal(r1.status, 200);
    const body1 = await r1.json();
    assert.equal(body1.model, 'qwen2.5-coder-14b');
    assert.equal(body1.output[0].content[0].text, 'FROM_FALLBACK');
    assert.equal(primaryHits, 2);

    // Hot-reload config without restarting proxy.
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        models: {
          'qwen2.5-coder-14b': {
            primary: { baseUrl: hotPrimary.url, model: 'Qwen/Primary-14B', wire: 'chat', maxRetries: 0 },
          },
        },
      }),
    );

    const r2 = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen2.5-coder-14b', stream: false, input: 'hi again' }),
    });
    assert.equal(r2.status, 200);
    const body2 = await r2.json();
    assert.equal(body2.output[0].content[0].text, 'FROM_HOT_PRIMARY');
    assert.equal(hotPrimaryHits, 1);

    const lines = fs.readFileSync(usageLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].fallbackUsed, true);
    assert.equal(lines[0].routeRole, 'fallback');
    assert.equal(lines[1].routeRole, 'primary');

    buildUsageJsonFromLogs({ usageLogPath, workspacePath: tmpDir, outPath: usageJsonPath });
    const pyCheck = execFileSync(
      HARNESS_PYTHON,
      [
        '-c',
        [
          'import json, sys, pathlib',
          `sys.path.insert(0, ${JSON.stringify(HARNESS_ROOT)})`,
          'from harness import usage',
          `doc = json.loads(pathlib.Path(${JSON.stringify(usageJsonPath)}).read_text())`,
          "rev = usage.review(doc, ['qwen2.5-coder-14b'], ())",
          'print(json.dumps(rev))',
        ].join('; '),
      ],
      { encoding: 'utf8' },
    );
    const review = JSON.parse(pyCheck.trim());
    assert.equal(review.model_flags, '');
    assert.equal(review.models_used, 'qwen2.5-coder-14b');
  } finally {
    await proxy.stop();
    await Promise.all([deadPrimary.close(), fallbackSrv.close(), hotPrimary.close()]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('live Codex CLI 0.174.0 completes MCP spike_ping tool roundtrip through llm-proxy.mjs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-proxy-codex-e2e-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const workDir = path.join(tmpDir, 'work');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const usageLogPath = path.join(tmpDir, 'llm-usage.jsonl');

  let turn = 0;
  let verifiedToolOutput = null;

  const mockVllm = await startMockServer(async (req, res) => {
    const reqJson = await readReqJson(req);
    turn += 1;

    if (turn === 1) {
      const spikeTool = (reqJson.tools || []).find((t) => t.function?.name === 'mcp__factory___spike_ping');
      assert.ok(spikeTool, `Expected mcp__factory___spike_ping tool in Codex request, got ${(reqJson.tools || []).map((t) => t.function?.name).join(',')}`);
      assert.equal(
        (reqJson.tools || []).some((t) => t.function?.name?.startsWith('multi_agent_v1')),
        false,
        'Expected multi_agent_v1 namespace excluded',
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-turn1',
        model: reqJson.model,
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_e2e_1',
              type: 'function',
              function: {
                name: spikeTool.function.name,
                arguments: JSON.stringify({ message: 'day2-e2e' }),
              },
            }],
          },
        }],
        usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
      }));
      return;
    }

    const toolMsg = (reqJson.messages || []).find((m) => m.role === 'tool' && m.tool_call_id === 'call_e2e_1');
    verifiedToolOutput = toolMsg ? toolMsg.content : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-turn2',
      model: reqJson.model,
      choices: [{
        message: { role: 'assistant', content: 'DAY2_PROXY_E2E_OK' },
      }],
      usage: { prompt_tokens: 150, completion_tokens: 8, total_tokens: 158 },
    }));
  });

  const proxy = createLlmProxyServer({
    config: {
      models: {
        'qwen2.5-coder-14b': {
          primary: {
            baseUrl: mockVllm.url,
            model: 'Qwen/Qwen2.5-Coder-14B-Instruct-AWQ',
            wire: 'chat',
            excludeToolNamespaces: ['multi_agent_v1'],
          },
        },
      },
    },
    usageLogPath,
    port: 0,
  });
  const proxyPort = await proxy.start();

  fs.writeFileSync(
    path.join(codexHome, 'config.toml'),
    [
      'model_provider = "dfproxy"',
      'model = "qwen2.5-coder-14b"',
      'approval_policy = "never"',
      '',
      `[projects.${JSON.stringify(workDir)}]`,
      'trust_level = "trusted"',
      '',
      '[model_providers.dfproxy]',
      'name = "DFProxy"',
      `base_url = "http://127.0.0.1:${proxyPort}/v1"`,
      'wire_api = "responses"',
      '',
      '[mcp_servers.factory]',
      'command = "node"',
      `args = [${JSON.stringify(SPIKE_MCP_PATH)}]`,
      'tool_timeout_sec = 60',
      'default_tools_approval_mode = "approve"',
      '',
    ].join('\n'),
  );

  try {
    const codexResult = await new Promise((resolve, reject) => {
      const child = spawn(
        'codex',
        [
          'exec',
          '--skip-git-repo-check',
          '-C', workDir,
          'Call spike_ping with day2-e2e and report result.',
        ],
        {
          env: { ...process.env, CODEX_HOME: codexHome },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`codex exec timed out\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
      }, 15_000);
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(codexResult.code, 0, `Codex failed: ${codexResult.stderr}`);
    assert.match(codexResult.stdout, /DAY2_PROXY_E2E_OK/);
    assert.ok(verifiedToolOutput && verifiedToolOutput.includes('"echo":"day2-e2e"'), `Unexpected tool output: ${verifiedToolOutput}`);
    assert.ok(fs.existsSync(usageLogPath));
  } finally {
    await proxy.stop();
    await mockVllm.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fallback FIFO queue enforces maxConcurrency=1 across concurrent failover requests', async () => {
  let inFlight = 0;
  let maxObservedInFlight = 0;
  const order = [];

  const deadPrimary = await startMockServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'down' }));
  });

  const slowFallback = await startMockServer(async (req, res) => {
    const reqJson = await readReqJson(req);
    inFlight += 1;
    if (inFlight > maxObservedInFlight) maxObservedInFlight = inFlight;
    const tag = reqJson.messages?.[0]?.content || '';
    order.push(tag);
    await new Promise((r) => setTimeout(r, 60));
    inFlight -= 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: `fb-${tag}`,
      model: reqJson.model,
      choices: [{ message: { role: 'assistant', content: `OK:${tag}` } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });

  const proxy = createLlmProxyServer({
    config: {
      models: {
        'qwen2.5-14b': {
          primary: { baseUrl: deadPrimary.url, model: 'p', wire: 'chat', maxRetries: 0 },
          fallback: { baseUrl: slowFallback.url, model: 'f', wire: 'chat', maxRetries: 0 },
        },
      },
    },
    port: 0,
  });
  const port = await proxy.start();

  try {
    const responses = await Promise.all(
      ['r1', 'r2', 'r3'].map((tag) => fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen2.5-14b', stream: false, input: tag }),
      }).then((r) => r.json())),
    );
    assert.equal(maxObservedInFlight, 1, `Expected maxConcurrency=1 on fallback, saw ${maxObservedInFlight}`);
    assert.equal(order.length, 3);
    assert.deepEqual(responses.map((r) => r.output[0].content[0].text), ['OK:r1', 'OK:r2', 'OK:r3']);
  } finally {
    await proxy.stop();
    await Promise.all([deadPrimary.close(), slowFallback.close()]);
  }
});

test('compacts Band developer boilerplate while keeping Operator briefing and rescues JSON tool calls', () => {
  const bandDeveloperText = [
    'You are running inside Band, a multi-participant chat runtime.',
    '## Room work',
    'Lots of irrelevant plan diagram and artifact documentation... '.repeat(40),
    '## Operator briefing',
    'You are Builder in a 4-seat factory. Build clean code.',
    '## Band access on this computer',
    'Huge grant list and CLI examples... '.repeat(40),
    'Band API and identity rules:',
    '- you are the local Band agent: df-builder (@grujovic.igor89/df-builder) | id=123',
    '- never call Band Human APIs',
    'Room context at session start:',
    '- chat_room_id: room-1',
    '- participants:',
    '  - df-coordinator (@grujovic.igor89/df-coordinator)',
  ].join('\n');

  const nsMap = new Map();
  const chatReq = translateResponsesRequestToChat(
    {
      model: 'qwen2.5-14b',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: bandDeveloperText }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Start stage 1' }] },
      ],
      tools: [
        { type: 'function', name: 'jam_send', parameters: { type: 'object' } },
        {
          type: 'namespace',
          name: 'mcp__factory',
          tools: [{ type: 'function', name: 'dfmcp_prepare', parameters: { type: 'object' } }],
        },
      ],
    },
    'qwen2.5-14b',
    {
      stripNamespacePrefix: true,
      compactSystemPrompt: 'Compact system.',
      namespaceMapOut: nsMap,
    },
  );

  const devMsg = chatReq.messages[1].content;
  assert.ok(devMsg.length < bandDeveloperText.length / 4, `Expected >75% reduction, got ${devMsg.length} vs ${bandDeveloperText.length}`);
  assert.match(devMsg, /## Operator briefing/);
  assert.match(devMsg, /You are Builder in a 4-seat factory/);
  assert.match(devMsg, /you are the local Band agent: df-builder/);
  assert.match(devMsg, /Room context at session start:/);
  assert.doesNotMatch(devMsg, /Band access on this computer/);
  assert.doesNotMatch(devMsg, /Lots of irrelevant plan diagram/);

  const allowed = new Set(chatReq.tools.map((t) => t.function.name));

  // Fenced JSON tool call rescue + namespace restoration + deduplication.
  const rescued = translateChatCompletionToResponsesObject(
    {
      id: 'chatcmpl-rescue',
      choices: [{
        message: {
          role: 'assistant',
          content: '```json\n{"name": "dfmcp_prepare", "arguments": {"stage": 1}}\n```\n```json\n{"name": "dfmcp_prepare", "arguments": {"stage": 1}}\n```',
        },
      }],
      usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
    },
    'qwen2.5-14b',
    { namespaceMap: nsMap, allowedToolNames: allowed, rescueTextToolCalls: true },
  );
  assert.equal(rescued.output.length, 1);
  assert.equal(rescued.output[0].type, 'function_call');
  assert.equal(rescued.output[0].namespace, 'mcp__factory');
  assert.equal(rescued.output[0].name, 'dfmcp_prepare');
  assert.equal(rescued.output[0].arguments, '{"stage":1}');

  // Unknown tool names must NOT be rescued; original text must remain intact.
  const rejected = translateChatCompletionToResponsesObject(
    {
      id: 'chatcmpl-reject',
      choices: [{
        message: {
          role: 'assistant',
          content: '```json\n{"name": "evil_unknown_tool", "arguments": {"x": 1}}\n```',
        },
      }],
    },
    'qwen2.5-14b',
    { namespaceMap: nsMap, allowedToolNames: allowed, rescueTextToolCalls: true },
  );
  assert.equal(rejected.output.length, 1);
  assert.equal(rejected.output[0].type, 'message');
  assert.match(rejected.output[0].content[0].text, /evil_unknown_tool/);
});

test('preserves ## Operating Rules inside Operator briefing, strips jam_no_reply incoming boilerplate, and compacts long conversations under maxContextTokens without breaking tool pairs', () => {
  const developerPrompt = [
    'You are running inside Band, a multi-participant chat runtime.',
    '## Operator briefing',
    '# Role: Builder',
    'You build offline services.',
    '## Operating Rules',
    '1. Always read ./stage-N-spec.md first.',
    '2. Never use pip install.',
    '## Band access on this computer',
    'Huge band access boilerplate... ' + 'x'.repeat(2000),
    '- you are the local Band agent: df14-builder',
    'Room context at session start:',
    '- participants: df14-coordinator, df14-builder',
  ].join('\n');

  const incomingBandMsg = [
    '[INCOMING BAND MESSAGE]',
    'Explicitly settle this message with exactly one `jam_reply_to_message` or `jam_no_reply` action before the turn ends.',
    'Lots of settlement rules...',
    '<band-message id="m1" from="owner/df14-coordinator">',
    '@owner/df14-builder Start Stage 1.',
    '</band-message>',
  ].join('\n');

  const input = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: developerPrompt }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/tmp/wt</cwd></environment_context>' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: incomingBandMsg }] },
  ];

  // Add 18 bulky tool-call turns (~14,000+ tokens) to force sliding-window compaction.
  for (let i = 1; i <= 18; i += 1) {
    input.push({
      type: 'function_call',
      call_id: `call_${i}`,
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: `cat stage-1/file_${i}.py` }),
    });
    input.push({
      type: 'function_call_output',
      call_id: `call_${i}`,
      output: `FILE_${i}_CONTENT ` + 'a'.repeat(2400),
    });
  }

  const chatReq = translateResponsesRequestToChat(
    { input, tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }] },
    'qwen3-14b',
    {
      compactSystemPrompt: 'Compact system.',
      maxContextTokens: 3000,
    },
  );

  // 1. Operating Rules preserved; Band access stripped.
  const devMsg = chatReq.messages.find((m) => m.role === 'system' && m.content.includes('## Operator briefing'));
  assert.ok(devMsg, 'Expected Operator briefing system message');
  assert.match(devMsg.content, /## Operating Rules/);
  assert.match(devMsg.content, /Always read \.\/stage-N-spec\.md first/);
  assert.doesNotMatch(devMsg.content, /Band access on this computer/);

  // 2. Incoming Band settlement boilerplate stripped.
  const allText = JSON.stringify(chatReq.messages);
  assert.doesNotMatch(allText, /Explicitly settle this message with exactly one/);

  // 3. Compacted strictly under budget, keeping latest tool turn intact and zero orphaned tool messages.
  assert.ok(allText.length < 3000 * 4, `Expected compacted payload under budget, got ${allText.length} chars`);
  assert.match(allText, /FILE_18_CONTENT/, 'Latest tool output must be preserved');
  assert.match(allText, /compacted to stay within 3000-token context budget/);

  for (let i = 0; i < chatReq.messages.length; i += 1) {
    if (chatReq.messages[i].role === 'tool') {
      const prev = chatReq.messages[i - 1];
      assert.ok(
        prev && (prev.role === 'tool' || (prev.role === 'assistant' && Array.isArray(prev.tool_calls))),
        `Orphaned tool message at index ${i}`,
      );
    }
  }
});

test('parseChatSseToCompletion reassembles multi-chunk SSE tool_calls and usage cleanly', () => {
  const sse = [
    'data: {"id":"chatcmpl-sse1","model":"qwen3-14b","created":1700000000,"choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"exec_command","arguments":"{\\"cmd\\":"}}]}}]}',
    '',
    'data: {"id":"chatcmpl-sse1","model":"qwen3-14b","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":" \\"ls -la\\"}"}}]}}]}',
    '',
    'data: {"id":"chatcmpl-sse1","model":"qwen3-14b","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    '',
    'data: {"id":"chatcmpl-sse1","model":"qwen3-14b","choices":[],"usage":{"prompt_tokens":3456,"completion_tokens":42,"total_tokens":3498}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');

  const comp = parseChatSseToCompletion(sse, 'qwen3-14b');
  assert.equal(comp.id, 'chatcmpl-sse1');
  assert.equal(comp.model, 'qwen3-14b');
  assert.equal(comp.choices[0].finish_reason, 'tool_calls');
  assert.equal(comp.choices[0].message.content, null);
  assert.equal(comp.choices[0].message.tool_calls.length, 1);
  assert.equal(comp.choices[0].message.tool_calls[0].id, 'call_1');
  assert.equal(comp.choices[0].message.tool_calls[0].function.name, 'exec_command');
  assert.deepEqual(JSON.parse(comp.choices[0].message.tool_calls[0].function.arguments), { cmd: 'ls -la' });
  assert.equal(comp.usage.prompt_tokens, 3456);
  assert.equal(comp.usage.completion_tokens, 42);
});

test('proxy retries once on truncated length tool_calls JSON and recovers valid tool call cleanly', async () => {
  const seenRequests = [];
  const mockUpstream = await startMockServer(async (req, res) => {
    const body = await readReqJson(req);
    seenRequests.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (seenRequests.length === 1) {
      res.end(JSON.stringify({
        id: 'chat-trunc-1',
        model: 'deepseek-chat',
        choices: [{
          index: 0,
          finish_reason: 'length',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_trunc',
              type: 'function',
              function: { name: 'jam_send', arguments: '{"body":"huge truncated json' },
            }],
          },
        }],
        usage: { prompt_tokens: 1000, completion_tokens: 6000, total_tokens: 7000 },
      }));
      return;
    }
    res.end(JSON.stringify({
      id: 'chat-rec-2',
      model: 'deepseek-chat',
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_ok',
            type: 'function',
            function: { name: 'jam_send', arguments: '{"body":"short handoff"}' },
          }],
        },
      }],
      usage: { prompt_tokens: 1100, completion_tokens: 25, total_tokens: 1125 },
    }));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-proxy-trunc-'));
  const upstreamsPath = path.join(tmpDir, 'upstreams.json');
  fs.writeFileSync(upstreamsPath, JSON.stringify({
    models: {
      'deepseek-flash': {
        primary: { baseUrl: mockUpstream.url, model: 'deepseek-chat', maxTokens: 8192 },
      },
    },
  }));
  const proxy = createLlmProxyServer({
    configPath: upstreamsPath,
    usageLogPath: path.join(tmpDir, 'usage.jsonl'),
    host: '127.0.0.1',
    port: 0,
  });
  const proxyPort = await proxy.start();

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-flash',
        stream: false,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Dispatch Stage 1' }] }],
      }),
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(seenRequests.length, 2);
    assert.match(seenRequests[1].messages.at(-1).content, /truncated at max_tokens/i);
    assert.equal(json.status, 'completed');
    assert.equal(json.output[0].type, 'function_call');
    assert.equal(json.output[0].name, 'jam_send');
    assert.equal(json.output[0].arguments, '{"body":"short handoff"}');

    // Direct translation of unrecovered truncated tool_calls must mark status incomplete rather than returning bogus tool call.
    const unrecovered = translateChatCompletionToResponsesObject({
      choices: [{
        index: 0,
        finish_reason: 'length',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c_bad', type: 'function', function: { name: 'jam_send', arguments: '{"body":"cut' } }],
        },
      }],
    }, 'deepseek-flash');
    assert.equal(unrecovered.status, 'incomplete');
    assert.equal(unrecovered.incomplete_details?.reason, 'max_output_tokens');
    assert.equal(unrecovered.output.some((item) => item.type === 'function_call'), false);
  } finally {
    await proxy.stop();
    await mockUpstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('proxy retries once when thinking model exhausts max_tokens with empty content and no tool calls', async () => {
  const seenRequests = [];
  const mockUpstream = await startMockServer(async (req, res) => {
    const body = await readReqJson(req);
    seenRequests.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (seenRequests.length === 1) {
      res.end(JSON.stringify({
        id: 'chatcmpl_reason_cut',
        model: 'deepseek-flash',
        choices: [{
          index: 0,
          finish_reason: 'length',
          message: {
            role: 'assistant',
            content: '',
            reasoning_content: 'Long reasoning that hit max_tokens...',
          },
        }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 8192,
          completion_tokens_details: { reasoning_tokens: 8192 },
          total_tokens: 8292,
        },
      }));
      return;
    }
    res.end(JSON.stringify({
      id: 'chatcmpl_reason_ok',
      model: 'deepseek-flash',
      choices: [{
        index: 0,
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: 'Concise arbitration ruling.',
          reasoning_content: 'Short check.',
        },
      }],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 40,
        completion_tokens_details: { reasoning_tokens: 25 },
        total_tokens: 160,
      },
    }));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-proxy-reason-cut-'));
  const upstreamsPath = path.join(tmpDir, 'upstreams.json');
  fs.writeFileSync(upstreamsPath, JSON.stringify({
    models: {
      'deepseek-flash': {
        primary: { baseUrl: mockUpstream.url, model: 'deepseek-flash', maxTokens: 32768 },
      },
    },
  }));
  const proxy = createLlmProxyServer({
    configPath: upstreamsPath,
    usageLogPath: path.join(tmpDir, 'usage.jsonl'),
    host: '127.0.0.1',
    port: 0,
  });
  const proxyPort = await proxy.start();

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-flash',
        stream: false,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Arbitrate Stage 1' }] }],
      }),
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(seenRequests.length, 2);
    assert.match(seenRequests[1].messages.at(-1).content, /exhausted max_tokens during reasoning/i);
    assert.equal(json.status, 'completed');
    assert.equal(json.output[0].content[0].text, 'Concise arbitration ruling.');
    assert.equal(json.usage.output_tokens_details.reasoning_tokens, 25);
  } finally {
    await proxy.stop();
    await mockUpstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
