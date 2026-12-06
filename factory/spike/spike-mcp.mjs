import { setTimeout as delay } from 'node:timers/promises';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'dark-factory-spike', version: '0.1.0' };

const TOOLS = [
  {
    name: 'spike_ping',
    description: 'Return an echo payload with process working directory and PID.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Short message to echo back.' },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'spike_sleep',
    description: 'Sleep for the requested number of seconds to test MCP execution timeouts.',
    inputSchema: {
      type: 'object',
      properties: {
        seconds: {
          type: 'integer',
          minimum: 1,
          maximum: 120,
          description: 'Number of seconds to sleep (1..120).',
        },
      },
      required: ['seconds'],
      additionalProperties: false,
    },
  },
];

let useContentLength = false;
let buffer = Buffer.alloc(0);

function send(payload) {
  const json = JSON.stringify(payload);
  if (useContentLength) {
    const body = Buffer.from(json, 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    process.stdout.write(Buffer.concat([header, body]));
  } else {
    process.stdout.write(json + '\n');
  }
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleToolCall(params) {
  const name = params?.name;
  const args = params?.arguments ?? {};
  if (name === 'spike_ping') {
    if (typeof args.message !== 'string') {
      throw new Error('Invalid argument: message must be a string');
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            echo: args.message,
            cwd: process.cwd(),
            pid: process.pid,
          }),
        },
      ],
    };
  }
  if (name === 'spike_sleep') {
    const seconds = args.seconds;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 120) {
      throw new Error('Invalid argument: seconds must be an integer between 1 and 120');
    }
    await delay(seconds * 1000);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: true, sleptSeconds: seconds }),
        },
      ],
    };
  }
  throw new Error(`Unknown tool: ${String(name)}`);
}

async function dispatchMessage(rawText) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch (err) {
    process.stderr.write(`[spike-mcp] JSON parse error: ${err.message}\n`);
    return;
  }

  // Notifications have no id and expect no response.
  if (msg.id === undefined || msg.id === null) {
    return;
  }

  try {
    switch (msg.method) {
      case 'initialize': {
        const protocolVersion = msg.params?.protocolVersion || DEFAULT_PROTOCOL_VERSION;
        sendResult(msg.id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
        break;
      }
      case 'ping': {
        sendResult(msg.id, {});
        break;
      }
      case 'tools/list': {
        sendResult(msg.id, { tools: TOOLS });
        break;
      }
      case 'tools/call': {
        const result = await handleToolCall(msg.params);
        sendResult(msg.id, result);
        break;
      }
      default: {
        sendError(msg.id, -32601, `Method not found: ${String(msg.method)}`);
      }
    }
  } catch (err) {
    if (msg.method === 'tools/call') {
      sendResult(msg.id, {
        isError: true,
        content: [{ type: 'text', text: err.message }],
      });
    } else {
      sendError(msg.id, -32603, err.message);
    }
  }
}

function drainBuffer() {
  while (buffer.length > 0) {
    const preview = buffer.subarray(0, 64).toString('ascii');
    if (preview.startsWith('Content-Length:')) {
      useContentLength = true;
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const headerStr = buffer.subarray(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!match) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + length) return;
      const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
      buffer = buffer.subarray(bodyStart + length);
      void dispatchMessage(body);
    } else {
      const nlIndex = buffer.indexOf('\n');
      if (nlIndex === -1) return;
      const line = buffer.subarray(0, nlIndex).toString('utf8').trim();
      buffer = buffer.subarray(nlIndex + 1);
      if (line.length > 0) {
        void dispatchMessage(line);
      }
    }
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drainBuffer();
});

process.stdin.on('end', () => {
  process.exit(0);
});
