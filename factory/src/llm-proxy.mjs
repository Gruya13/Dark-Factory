import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const NAMESPACE_SEP = '___';

function compactBandDeveloperPrompt(rawText) {
  if (
    typeof rawText !== 'string'
    || !rawText.includes('You are running inside Band, a multi-participant chat runtime.')
  ) {
    return rawText;
  }

  const briefingMatch = rawText.match(/## Operator briefing\b[\s\S]*?(?=\n## Band |\n## Room |\nRoom context at session start:|$)/);
  if (!briefingMatch) {
    return rawText;
  }

  const parts = [briefingMatch[0].trim()];
  const identityMatch = rawText.match(/^- you are the local Band agent:.*$/m);
  if (identityMatch) {
    parts.push(
      `${identityMatch[0].trim()}\n- Use jam_send to message peers in the room by @handle. Never call jam_no_reply or jam_reply_to_message. When finished, reply 'Done.' to end your turn.`,
    );
  }
  const roomMatch = rawText.match(/Room context at session start:[\s\S]*$/);
  if (roomMatch) {
    parts.push(roomMatch[0].trim());
  }
  return parts.join('\n\n').trim();
}

function compactIncomingBandMessage(rawText) {
  if (typeof rawText !== 'string' || !rawText.includes('[INCOMING BAND MESSAGE]')) {
    return rawText;
  }
  const tagIdx = rawText.indexOf('<band-message');
  if (tagIdx !== -1) {
    return rawText.slice(tagIdx).trim();
  }
  return rawText;
}

function estimateMessageTokens(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  let chars = 0;
  if (typeof msg.content === 'string') {
    chars += msg.content.length;
  } else if (msg.content != null) {
    chars += JSON.stringify(msg.content).length;
  }
  if (Array.isArray(msg.tool_calls)) {
    chars += JSON.stringify(msg.tool_calls).length;
  }
  return Math.ceil(chars / 3.2) + 8;
}

export function compactMessagesToTokenBudget(messages, tools, maxContextTokens) {
  if (!Number.isInteger(maxContextTokens) || maxContextTokens <= 0 || !Array.isArray(messages) || messages.length === 0) {
    return messages;
  }

  const toolsTokens = Array.isArray(tools) && tools.length > 0
    ? Math.ceil(JSON.stringify(tools).length / 3.2) + 32
    : 0;

  const totalTokens = (arr) => toolsTokens + arr.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

  let working = messages.map((m) => ({ ...m }));
  if (totalTokens(working) <= maxContextTokens) {
    return working;
  }

  // Pass 1: Compact older tool outputs (anything before the last 6 messages).
  const recentCutoff = Math.max(0, working.length - 6);
  for (let i = 0; i < recentCutoff; i += 1) {
    const m = working[i];
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 320) {
      m.content = `${m.content.slice(0, 200)}\n... [older tool output compacted by llm-proxy]`;
    }
  }
  if (totalTokens(working) <= maxContextTokens) {
    return working;
  }

  // Pass 2: Split pinned leading system messages from conversation groups,
  // keeping assistant(tool_calls) + matching tool outputs atomic so tool pairing never breaks.
  const pinnedSystem = [];
  let idx = 0;
  while (idx < working.length && working[idx].role === 'system') {
    pinnedSystem.push(working[idx]);
    idx += 1;
  }

  const groups = [];
  while (idx < working.length) {
    const m = working[idx];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const grp = [m];
      idx += 1;
      while (idx < working.length && working[idx].role === 'tool') {
        grp.push(working[idx]);
        idx += 1;
      }
      groups.push(grp);
    } else {
      groups.push([m]);
      idx += 1;
    }
  }

  let droppedCount = 0;
  const noticeMsg = () => ({
    role: 'user',
    content: `[llm-proxy: ${droppedCount} earlier turn(s) compacted to stay within ${maxContextTokens}-token context budget. Continue from the latest messages below.]`,
  });

  const buildCandidate = () => {
    const flat = [...pinnedSystem];
    if (droppedCount > 0) {
      // Keep first user message (environment context) if it wasn't dropped, then notice, then rest.
      if (groups.length > 1 && groups[0].length === 1 && groups[0][0].role === 'user') {
        flat.push(...groups[0], noticeMsg());
        for (let g = 1; g < groups.length; g += 1) flat.push(...groups[g]);
      } else {
        flat.push(noticeMsg());
        for (const grp of groups) flat.push(...grp);
      }
    } else {
      for (const grp of groups) flat.push(...grp);
    }
    return flat;
  };

  while (totalTokens(buildCandidate()) > maxContextTokens && groups.length > 2) {
    // Prefer keeping groups[0] if it's the initial user environment message, dropping index 1 first.
    const dropIdx = (groups[0].length === 1 && groups[0][0].role === 'user' && groups.length > 2) ? 1 : 0;
    groups.splice(dropIdx, 1);
    droppedCount += 1;
  }

  // If still over budget with 2 groups left and groups[0] is large, drop groups[0] too.
  if (totalTokens(buildCandidate()) > maxContextTokens && groups.length > 1) {
    groups.shift();
    droppedCount += 1;
  }

  return buildCandidate();
}

function extractBalancedJsonCandidates(text) {
  const candidates = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          candidates.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return candidates;
}

export function extractRescuedToolCalls(text, allowedToolNames) {
  if (typeof text !== 'string' || !text.trim() || !(allowedToolNames instanceof Set) || allowedToolNames.size === 0) {
    return [];
  }

  const rawBlocks = [];
  const fencedRe = /```(?:json|tool_call)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fencedRe.exec(text)) !== null) {
    if (m[1] && m[1].trim()) rawBlocks.push(m[1].trim());
  }
  const tagRe = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  while ((m = tagRe.exec(text)) !== null) {
    if (m[1] && m[1].trim()) rawBlocks.push(m[1].trim());
  }
  if (rawBlocks.length === 0 && text.includes('{') && text.includes('"name"')) {
    rawBlocks.push(...extractBalancedJsonCandidates(text));
  }

  const rescued = [];
  const seen = new Set();

  const tryPush = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name || !allowedToolNames.has(name)) return;
    const rawArgs = obj.arguments !== undefined ? obj.arguments : obj.args;
    let argsStr = '{}';
    if (typeof rawArgs === 'string') {
      try {
        JSON.parse(rawArgs);
        argsStr = rawArgs;
      } catch {
        return;
      }
    } else if (rawArgs !== undefined) {
      argsStr = JSON.stringify(rawArgs);
    }
    const dedupeKey = `${name}\0${argsStr}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    rescued.push({
      id: `call_rescued_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`,
      type: 'function',
      function: { name, arguments: argsStr },
    });
  };

  for (const block of rawBlocks) {
    let parsed;
    try {
      parsed = JSON.parse(block);
    } catch {
      const subCandidates = extractBalancedJsonCandidates(block);
      for (const sub of subCandidates) {
        try {
          tryPush(JSON.parse(sub));
        } catch {
          // ignore invalid fragment
        }
      }
      continue;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) tryPush(item);
    } else {
      tryPush(parsed);
    }
  }

  return rescued;
}

function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
    } else if (part && typeof part === 'object') {
      if (typeof part.text === 'string') {
        parts.push(part.text);
      } else if (typeof part.input_text === 'string') {
        parts.push(part.input_text);
      } else if (typeof part.output_text === 'string') {
        parts.push(part.output_text);
      }
    }
  }
  return parts.join('\n');
}

/**
 * Convert an OpenAI Responses API request body (`/v1/responses`, used by Codex CLI)
 * into a standard OpenAI Chat Completions payload (`/v1/chat/completions`, used by vLLM/open-weight APIs).
 */
export function translateResponsesRequestToChat(
  reqBody,
  upstreamModelOverride,
  {
    excludeToolNamespaces = [],
    excludeTools = [],
    stripSystemBlocks = false,
    stripNamespacePrefix = false,
    compactSystemPrompt = '',
    coalesceRoles = false,
    maxContextTokens = 0,
    namespaceMapOut = null,
  } = {},
) {
  const messages = [];
  const excludedSet = new Set(excludeToolNamespaces);
  const excludedToolsSet = new Set(excludeTools);

  const cleanSystemText = (text) => {
    if (!stripSystemBlocks || typeof text !== 'string') return text;
    return text
      .replace(/<skills_instructions>[\s\S]*?<\/skills_instructions>/gi, '')
      .replace(/<recommended_plugins>[\s\S]*?<\/recommended_plugins>/gi, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };

  if (typeof compactSystemPrompt === 'string' && compactSystemPrompt.trim().length > 0) {
    messages.push({ role: 'system', content: compactSystemPrompt.trim() });
  } else if (typeof reqBody?.instructions === 'string' && reqBody.instructions.trim().length > 0) {
    messages.push({ role: 'system', content: cleanSystemText(reqBody.instructions) });
  }

  const input = reqBody?.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const itemType = item.type;

      if (itemType === 'reasoning') {
        continue;
      }

      if (itemType === 'function_call') {
        const flatName = item.namespace && !stripNamespacePrefix
          ? `${item.namespace}${NAMESPACE_SEP}${item.name || ''}`
          : (item.name || '');
        const toolCall = {
          id: item.call_id || item.id || `call_${crypto.randomUUID().slice(0, 8)}`,
          type: 'function',
          function: {
            name: flatName,
            arguments: typeof item.arguments === 'string'
              ? item.arguments
              : JSON.stringify(item.arguments ?? {}),
          },
        };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant') {
          if (!Array.isArray(prev.tool_calls)) {
            prev.tool_calls = [];
          }
          if (prev.content === '') {
            prev.content = null;
          }
          prev.tool_calls.push(toolCall);
        } else {
          messages.push({ role: 'assistant', content: null, tool_calls: [toolCall] });
        }
        continue;
      }

      if (itemType === 'function_call_output') {
        const outStr = Array.isArray(item.output)
          ? extractContentText(item.output)
          : (typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''));
        messages.push({
          role: 'tool',
          tool_call_id: item.call_id || '',
          content: outStr,
        });
        continue;
      }

      if (itemType === 'message' || (!itemType && item.role)) {
        const role = item.role === 'developer' ? 'system' : (item.role || 'user');
        let rawText = extractContentText(item.content);
        if (
          compactSystemPrompt
          && item.role === 'developer'
          && rawText.includes('You are a coding agent running in the Codex CLI')
        ) {
          continue;
        }
        if (compactSystemPrompt && item.role === 'developer') {
          rawText = compactBandDeveloperPrompt(rawText);
        }
        if (compactSystemPrompt && role === 'user') {
          rawText = compactIncomingBandMessage(rawText);
        }
        const text = role === 'system' ? cleanSystemText(rawText) : rawText;
        if (role === 'system' && !text) continue;
        messages.push({ role, content: text });
      }
    }
  }

  // Optionally coalesce consecutive system/user messages for strict chat templates (Mistral, Gemma).
  let finalMessages = messages;
  if (coalesceRoles) {
    finalMessages = [];
    for (const m of messages) {
      const prev = finalMessages[finalMessages.length - 1];
      if (
        prev
        && (m.role === 'system' || m.role === 'user')
        && prev.role === m.role
        && typeof prev.content === 'string'
        && typeof m.content === 'string'
      ) {
        prev.content = `${prev.content}\n\n${m.content}`;
      } else {
        finalMessages.push(m);
      }
    }
  }

  const chatPayload = {
    model: upstreamModelOverride || reqBody?.model || 'default',
    messages: finalMessages,
    stream: false,
  };

  if (Array.isArray(reqBody?.tools)) {
    const fnTools = [];
    for (const tool of reqBody.tools) {
      if (!tool || typeof tool !== 'object') continue;
      if (tool.type === 'function') {
        const fn = tool.function && typeof tool.function === 'object' ? tool.function : tool;
        if (!fn?.name || excludedToolsSet.has(fn.name)) continue;
        fnTools.push({
          type: 'function',
          function: {
            name: fn.name,
            ...(fn.description ? { description: fn.description } : {}),
            parameters: fn.parameters ?? { type: 'object', properties: {} },
          },
        });
      } else if (tool.type === 'namespace' && tool.name && !excludedSet.has(tool.name)) {
        for (const subTool of tool.tools || []) {
          if (!subTool || subTool.type !== 'function' || !subTool.name) continue;
          if (excludedToolsSet.has(subTool.name)) continue;
          const exposedName = stripNamespacePrefix
            ? subTool.name
            : `${tool.name}${NAMESPACE_SEP}${subTool.name}`;
          if (namespaceMapOut && stripNamespacePrefix) {
            namespaceMapOut.set(exposedName, tool.name);
          }
          fnTools.push({
            type: 'function',
            function: {
              name: exposedName,
              ...(subTool.description ? { description: subTool.description } : {}),
              parameters: subTool.parameters ?? { type: 'object', properties: {} },
            },
          });
        }
      }
    }
    if (fnTools.length > 0) {
      chatPayload.tools = fnTools;
      if (reqBody.tool_choice !== undefined) {
        chatPayload.tool_choice = reqBody.tool_choice;
      }
    }
  }

  if (Number.isInteger(maxContextTokens) && maxContextTokens > 0) {
    chatPayload.messages = compactMessagesToTokenBudget(
      chatPayload.messages,
      chatPayload.tools || [],
      maxContextTokens,
    );
  }

  if (typeof reqBody?.temperature === 'number') {
    chatPayload.temperature = reqBody.temperature;
  }
  if (typeof reqBody?.max_output_tokens === 'number') {
    chatPayload.max_tokens = reqBody.max_output_tokens;
  } else if (typeof reqBody?.max_tokens === 'number') {
    chatPayload.max_tokens = reqBody.max_tokens;
  }

  return chatPayload;
}

function isValidJsonArgs(raw) {
  if (typeof raw !== 'string') return true;
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

export function hasTruncatedToolCall(chatJson) {
  const choice = chatJson?.choices?.[0];
  const toolCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
  return toolCalls.some((tc) => !isValidJsonArgs(tc?.function?.arguments));
}

export function hasEmptyLengthTruncation(chatJson) {
  const choice = chatJson?.choices?.[0];
  if (choice?.finish_reason !== 'length') return false;
  const toolCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
  if (toolCalls.length > 0) return false;
  const content = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
  return content.length === 0;
}

/**
 * Convert an OpenAI Chat Completions JSON response into an OpenAI Responses object,
 * always preserving `requestedModel` so `harness/usage.py` records the declared mandate model.
 */
export function translateChatCompletionToResponsesObject(
  chatJson,
  requestedModel,
  {
    stripThinkTags = false,
    namespaceMap = null,
    allowedToolNames = null,
    rescueTextToolCalls = false,
  } = {},
) {
  const choice = chatJson?.choices?.[0] || {};
  const msg = choice.message || {};
  let text = typeof msg.content === 'string' ? msg.content : '';
  if (stripThinkTags && text) {
    text = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
  }

  let toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  if (toolCalls.length === 0 && rescueTextToolCalls && text) {
    const rescued = extractRescuedToolCalls(text, allowedToolNames);
    if (rescued.length > 0) {
      toolCalls = rescued;
      text = '';
    }
  }
  const finishReason = choice.finish_reason || null;
  const validToolCalls = toolCalls.filter((tc) => isValidJsonArgs(tc?.function?.arguments));
  const droppedTruncatedTools = validToolCalls.length < toolCalls.length;
  toolCalls = validToolCalls;
  const output = [];

  if (text.length > 0 || toolCalls.length === 0) {
    output.push({
      id: `msg_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
    });
  }

  for (const tc of toolCalls) {
    const argsStr = typeof tc?.function?.arguments === 'string'
      ? tc.function.arguments
      : JSON.stringify(tc?.function?.arguments ?? {});
    const rawName = tc?.function?.name || '';
    const sepIdx = rawName.indexOf(NAMESPACE_SEP);
    let namespace = sepIdx !== -1 ? rawName.slice(0, sepIdx) : null;
    const name = sepIdx !== -1 ? rawName.slice(sepIdx + NAMESPACE_SEP.length) : rawName;
    if (!namespace && namespaceMap && namespaceMap.has(name)) {
      namespace = namespaceMap.get(name);
    }
    output.push({
      id: `fc_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
      type: 'function_call',
      status: 'completed',
      call_id: tc.id || `call_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
      ...(namespace ? { namespace } : {}),
      name,
      arguments: argsStr,
    });
  }

  const u = chatJson?.usage || {};
  const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const cachedTokens = Number(
    u.prompt_tokens_details?.cached_tokens
    ?? u.input_tokens_details?.cached_tokens
    ?? 0,
  );
  const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const totalTokens = Number(u.total_tokens ?? (inputTokens + outputTokens));
  const isIncomplete = toolCalls.length === 0 && (finishReason === 'length' || droppedTruncatedTools);

  return {
    id: chatJson?.id || `resp_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
    object: 'response',
    status: isIncomplete ? 'incomplete' : 'completed',
    ...(isIncomplete ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    model: requestedModel || chatJson?.model || 'default',
    output,
    usage: {
      input_tokens: inputTokens,
      input_tokens_details: { cached_tokens: cachedTokens },
      output_tokens: outputTokens,
      output_tokens_details: { reasoning_tokens: Number(u.completion_tokens_details?.reasoning_tokens ?? 0) },
      total_tokens: totalTokens,
    },
  };
}

/**
 * Format an OpenAI Responses object as SSE frames compatible with Codex CLI `wire_api = "responses"`.
 */
export function formatResponsesSseStream(responseObj) {
  const events = [];
  let seq = 0;

  const push = (ev) => {
    events.push({ ...ev, sequence_number: seq });
    seq += 1;
  };

  push({
    type: 'response.created',
    response: {
      id: responseObj.id,
      object: 'response',
      status: 'in_progress',
      model: responseObj.model,
      output: [],
    },
  });

  const outputs = Array.isArray(responseObj.output) ? responseObj.output : [];
  outputs.forEach((item, outputIndex) => {
    if (item.type === 'message') {
      const text = item.content?.[0]?.text ?? '';
      push({
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: {
          id: item.id,
          type: 'message',
          status: 'in_progress',
          role: item.role || 'assistant',
          content: [],
        },
      });
      push({
        type: 'response.content_part.added',
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '' },
      });
      if (text.length > 0) {
        push({
          type: 'response.output_text.delta',
          item_id: item.id,
          output_index: outputIndex,
          content_index: 0,
          delta: text,
        });
      }
      push({
        type: 'response.output_text.done',
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        text,
      });
      push({
        type: 'response.content_part.done',
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        part: { type: 'output_text', text },
      });
      push({
        type: 'response.output_item.done',
        output_index: outputIndex,
        item,
      });
    } else if (item.type === 'function_call') {
      const args = item.arguments ?? '{}';
      push({
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: {
          id: item.id,
          type: 'function_call',
          status: 'in_progress',
          call_id: item.call_id,
          ...(item.namespace ? { namespace: item.namespace } : {}),
          name: item.name,
          arguments: '',
        },
      });
      if (args.length > 0) {
        push({
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: outputIndex,
          delta: args,
        });
      }
      push({
        type: 'response.function_call_arguments.done',
        item_id: item.id,
        output_index: outputIndex,
        arguments: args,
      });
      push({
        type: 'response.output_item.done',
        output_index: outputIndex,
        item,
      });
    }
  });

  push({
    type: 'response.completed',
    response: responseObj,
  });

  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join('');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON request body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function resolveApiKey(endpoint) {
  if (typeof endpoint?.apiKey === 'string' && endpoint.apiKey.length > 0) {
    return endpoint.apiKey;
  }
  if (typeof endpoint?.apiKeyEnv === 'string' && endpoint.apiKeyEnv.length > 0) {
    return process.env[endpoint.apiKeyEnv] || '';
  }
  return '';
}

function parseRetryAfterMs(headerVal, fallbackMs, maxRetryAfterMs) {
  if (!headerVal) return fallbackMs;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, maxRetryAfterMs);
  }
  return fallbackMs;
}

export function parseChatSseToCompletion(sseText, fallbackModel = 'default') {
  let id = `chatcmpl_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let model = fallbackModel;
  let created = Math.floor(Date.now() / 1000);
  let role = 'assistant';
  let content = '';
  let finishReason = 'stop';
  let usage = null;
  const toolCallsByIndex = new Map();

  for (const rawLine of String(sseText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    if (chunk.id) id = chunk.id;
    if (chunk.model) model = chunk.model;
    if (typeof chunk.created === 'number') created = chunk.created;
    if (chunk.usage && typeof chunk.usage === 'object') {
      usage = chunk.usage;
    }
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta || typeof delta !== 'object') continue;
    if (delta.role) role = delta.role;
    if (typeof delta.content === 'string') content += delta.content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc.index) ? tc.index : toolCallsByIndex.size;
        let entry = toolCallsByIndex.get(idx);
        if (!entry) {
          entry = {
            id: tc.id || `call_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`,
            type: tc.type || 'function',
            function: { name: '', arguments: '' },
          };
          toolCallsByIndex.set(idx, entry);
        }
        if (tc.id) entry.id = tc.id;
        if (tc.type) entry.type = tc.type;
        if (tc.function?.name) entry.function.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') {
          entry.function.arguments += tc.function.arguments;
        }
      }
    }
  }

  const toolCalls = [...toolCallsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

  const message = {
    role,
    content: content.length > 0 ? content : (toolCalls.length > 0 ? null : ''),
  };
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const result = {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  if (usage) {
    result.usage = usage;
  }
  return result;
}

async function fetchJsonWithRetries(url, payload, endpoint) {
  const maxRetries = Number.isInteger(endpoint.maxRetries) ? endpoint.maxRetries : 1;
  const retryBaseMs = Number.isFinite(endpoint.retryBaseMs) ? endpoint.retryBaseMs : 200;
  const maxRetryAfterMs = Number.isFinite(endpoint.maxRetryAfterMs) ? endpoint.maxRetryAfterMs : 2000;
  const timeoutMs = Number.isFinite(endpoint.timeoutMs) ? endpoint.timeoutMs : 120_000;
  const apiKey = resolveApiKey(endpoint);

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (resp.ok) {
        const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
        const text = await resp.text();
        clearTimeout(timer);
        if (payload?.stream === true && (contentType.includes('text/event-stream') || text.trimStart().startsWith('data:'))) {
          return parseChatSseToCompletion(text, payload.model);
        }
        return JSON.parse(text);
      }

      const errText = await resp.text().catch(() => '');
      clearTimeout(timer);
      const err = new Error(`Upstream HTTP ${resp.status}: ${errText.slice(0, 300)}`);
      err.status = resp.status;
      lastErr = err;

      if (!RETRYABLE_STATUSES.has(resp.status) || attempt === maxRetries) {
        throw err;
      }
      const waitMs = parseRetryAfterMs(resp.headers.get('retry-after'), retryBaseMs * (attempt + 1), maxRetryAfterMs);
      await new Promise((r) => setTimeout(r, waitMs));
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      const isRetryableHttp = err.status !== undefined ? RETRYABLE_STATUSES.has(err.status) : true;
      if (!isRetryableHttp || attempt === maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, retryBaseMs * (attempt + 1)));
    }
  }
  throw lastErr || new Error('Upstream request failed');
}

function appendUsageRecord(usageLogPath, record) {
  if (!usageLogPath) return;
  fs.mkdirSync(path.dirname(path.resolve(usageLogPath)), { recursive: true });
  fs.appendFileSync(usageLogPath, JSON.stringify(record) + '\n', 'utf8');
}

function extractUsageSummary(responseOrChatJson) {
  const u = responseOrChatJson?.usage || {};
  const inputTokens = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
  const cachedInputTokens = Number(
    u.input_tokens_details?.cached_tokens
    ?? u.prompt_tokens_details?.cached_tokens
    ?? 0,
  );
  const outputTokens = Number(u.output_tokens ?? u.completion_tokens ?? 0);
  return { inputTokens, cachedInputTokens, outputTokens };
}

function createFifoLimiter(maxConcurrency) {
  const limit = Math.max(1, Number(maxConcurrency) || 1);
  let active = 0;
  const queue = [];

  const pump = () => {
    while (active < limit && queue.length > 0) {
      const next = queue.shift();
      active += 1;
      Promise.resolve()
        .then(next.fn)
        .then(next.resolve, next.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };

  return {
    run(fn) {
      return new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        pump();
      });
    },
  };
}

/**
 * Create a local OpenAI-compatible proxy (`127.0.0.1:8080/v1`) supporting Codex `/v1/responses`,
 * `/v1/chat/completions`, hot-reloaded `upstreams.json`, primary->fallback failover, FIFO fallback queue, and JSONL telemetry.
 */
export function createLlmProxyServer({
  config = { models: {} },
  configPath = null,
  usageLogPath = null,
  host = '127.0.0.1',
  port = 8080,
} = {}) {
  let latestConfig = config;
  let activeUsageLogPath = usageLogPath ? path.resolve(usageLogPath) : null;
  const limiters = new Map();

  function getLimiter(key, maxConcurrency) {
    const cacheKey = `${key}:${maxConcurrency}`;
    if (!limiters.has(cacheKey)) {
      limiters.set(cacheKey, createFifoLimiter(maxConcurrency));
    }
    return limiters.get(cacheKey);
  }

  function loadCurrentConfig() {
    if (configPath && fs.existsSync(configPath)) {
      latestConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
    return latestConfig || { models: {} };
  }

  function resolveModelRoute(cfg, requestedModel) {
    const modelsMap = cfg?.models || {};
    return modelsMap[requestedModel] || modelsMap['*'] || null;
  }

  async function invokeWithFailover(route, requestedModel, body, incomingMode) {
    const candidates = [];
    if (route?.primary) candidates.push({ role: 'primary', endpoint: route.primary });
    if (route?.fallback) candidates.push({ role: 'fallback', endpoint: route.fallback });
    if (candidates.length === 0) {
      const err = new Error(`No primary/fallback upstream configured for model: ${requestedModel}`);
      err.status = 404;
      throw err;
    }

    let fallbackUsed = false;
    let fallbackReason = null;

    for (let i = 0; i < candidates.length; i += 1) {
      const { role, endpoint } = candidates[i];
      const baseUrl = String(endpoint.baseUrl || '').replace(/\/+$/, '');
      const wire = endpoint.wire || 'chat';
      const targetModel = endpoint.model || requestedModel;

      const execEndpoint = async () => {
        if (incomingMode === 'responses') {
          if (wire === 'responses') {
            const upstreamPayload = { ...body, model: targetModel, stream: false };
            const rawResp = await fetchJsonWithRetries(`${baseUrl}/responses`, upstreamPayload, endpoint);
            const normalizedResp = { ...rawResp, model: requestedModel };
            return { payload: normalizedResp, routeRole: role, baseUrl, fallbackUsed, fallbackReason };
          }
          const namespaceMap = new Map();
          const chatReq = translateResponsesRequestToChat(body, targetModel, {
            excludeToolNamespaces: endpoint.excludeToolNamespaces || [],
            excludeTools: endpoint.excludeTools || [],
            stripSystemBlocks: Boolean(endpoint.stripSystemBlocks),
            stripNamespacePrefix: Boolean(endpoint.stripNamespacePrefix),
            compactSystemPrompt: endpoint.compactSystemPrompt || '',
            coalesceRoles: Boolean(endpoint.coalesceRoles),
            maxContextTokens: Number.isInteger(endpoint.maxContextTokens) ? endpoint.maxContextTokens : 0,
            namespaceMapOut: namespaceMap,
          });
          if (endpoint.chatTemplateKwargs && typeof endpoint.chatTemplateKwargs === 'object') {
            chatReq.chat_template_kwargs = endpoint.chatTemplateKwargs;
          }
          if (endpoint.streamUpstream === true) {
            chatReq.stream = true;
            chatReq.stream_options = { include_usage: true };
          }
          if (chatReq.max_tokens === undefined) {
            chatReq.max_tokens = Number.isInteger(endpoint.maxTokens) ? endpoint.maxTokens : 2048;
          }
          if (typeof endpoint.reasoningEffort === 'string' && endpoint.reasoningEffort.length > 0) {
            chatReq.reasoning_effort = endpoint.reasoningEffort;
          }
          let chatJson = await fetchJsonWithRetries(`${baseUrl}/chat/completions`, chatReq, endpoint);
          if (hasTruncatedToolCall(chatJson)) {
            const retryChatReq = {
              ...chatReq,
              messages: [
                ...(chatReq.messages || []),
                {
                  role: 'user',
                  content: 'Your previous tool call was truncated at max_tokens with invalid JSON arguments. Emit a short, valid tool call (under 1,500 characters) and reference files on disk or dfmcp_read_spec instead of pasting large text.',
                },
              ],
            };
            chatJson = await fetchJsonWithRetries(`${baseUrl}/chat/completions`, retryChatReq, endpoint);
          } else if (hasEmptyLengthTruncation(chatJson)) {
            const retryChatReq = {
              ...chatReq,
              messages: [
                ...(chatReq.messages || []),
                {
                  role: 'user',
                  content: 'Your previous response exhausted max_tokens during reasoning before emitting a reply or tool call. Keep your reasoning brief and immediately emit a concise tool call or final answer.',
                },
              ],
            };
            chatJson = await fetchJsonWithRetries(`${baseUrl}/chat/completions`, retryChatReq, endpoint);
          }
          const allowedToolNames = new Set(
            (chatReq.tools || []).map((t) => t?.function?.name).filter(Boolean),
          );
          const respObj = translateChatCompletionToResponsesObject(chatJson, requestedModel, {
            stripThinkTags: Boolean(endpoint.stripThinkTags),
            namespaceMap,
            allowedToolNames,
            rescueTextToolCalls: Boolean(endpoint.rescueTextToolCalls),
          });
          return { payload: respObj, routeRole: role, baseUrl, fallbackUsed, fallbackReason };
        }

        // incomingMode === 'chat'
        const chatReq = { ...body, model: targetModel, stream: false };
        const chatJson = await fetchJsonWithRetries(`${baseUrl}/chat/completions`, chatReq, endpoint);
        return {
          payload: { ...chatJson, model: requestedModel },
          routeRole: role,
          baseUrl,
          fallbackUsed,
          fallbackReason,
        };
      };

      try {
        const effectiveMaxConc = Number.isInteger(endpoint.maxConcurrency)
          ? endpoint.maxConcurrency
          : (role === 'fallback' ? 1 : 0);
        if (effectiveMaxConc > 0) {
          return await getLimiter(`${role}:${baseUrl}`, effectiveMaxConc).run(execEndpoint);
        }
        return await execEndpoint();
      } catch (err) {
        if (i === 0 && candidates.length > 1) {
          fallbackUsed = true;
          fallbackReason = err.message;
          continue;
        }
        throw err;
      }
    }
    throw new Error('All upstream candidates exhausted');
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const cfg = loadCurrentConfig();

    let pathname = reqUrl.pathname;
    let routeModelOverride = null;
    const modelPrefixMatch = pathname.match(/^\/model\/([^/]+)(\/v1\/.*)$/);
    if (modelPrefixMatch) {
      routeModelOverride = decodeURIComponent(modelPrefixMatch[1]);
      pathname = modelPrefixMatch[2];
    }

    if (req.method === 'GET' && pathname === '/health') {
      const models = Object.keys(cfg?.models || {}).filter((k) => k !== '*');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', models, usageLogPath: activeUsageLogPath }));
      return;
    }

    if (req.method === 'POST' && pathname === '/admin/usage-log') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
        return;
      }
      const nextPath = typeof body?.usageLogPath === 'string' ? body.usageLogPath.trim() : '';
      if (!nextPath || !nextPath.endsWith('.jsonl')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'usageLogPath must be a non-empty .jsonl file path' }));
        return;
      }
      activeUsageLogPath = path.resolve(nextPath);
      fs.mkdirSync(path.dirname(activeUsageLogPath), { recursive: true });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, usageLogPath: activeUsageLogPath }));
      return;
    }

    if (req.method === 'GET' && pathname === '/v1/models') {
      const ids = Object.keys(cfg?.models || {}).filter((k) => k !== '*');
      const data = ids.map((id) => ({ id, object: 'model', created: 0, owned_by: 'dark-factory' }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data }));
      return;
    }

    if (
      req.method === 'POST'
      && (pathname === '/v1/responses' || pathname === '/v1/chat/completions')
    ) {
      const requestId = `req_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const startedAt = Date.now();
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err.message, type: 'invalid_request_error' } }));
        return;
      }

      const requestedModel = routeModelOverride || body.model || 'default';
      const route = resolveModelRoute(cfg, requestedModel);
      const incomingMode = pathname === '/v1/responses' ? 'responses' : 'chat';

      if (!route) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unknown model: ${requestedModel}`, type: 'invalid_request_error' } }));
        return;
      }

      try {
        const result = await invokeWithFailover(route, requestedModel, body, incomingMode);
        const usage = extractUsageSummary(result.payload);
        appendUsageRecord(activeUsageLogPath, {
          timestamp: new Date().toISOString(),
          requestId,
          requestedModel,
          routeRole: result.routeRole,
          upstreamBaseUrl: result.baseUrl,
          fallbackUsed: result.fallbackUsed,
          fallbackReason: result.fallbackReason,
          status: 200,
          latencyMs: Date.now() - startedAt,
          ...usage,
        });

        if (incomingMode === 'responses' && body.stream !== false) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.end(formatResponsesSseStream(result.payload));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.payload));
      } catch (err) {
        const status = err.status || 502;
        appendUsageRecord(activeUsageLogPath, {
          timestamp: new Date().toISOString(),
          requestId,
          requestedModel,
          routeRole: 'none',
          upstreamBaseUrl: '',
          fallbackUsed: true,
          fallbackReason: err.message,
          status,
          latencyMs: Date.now() - startedAt,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
        });
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err.message, type: 'upstream_error' } }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Not found: ${req.method} ${reqUrl.pathname}` } }));
  });

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address().port);
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
    getPort() {
      return server.address()?.port ?? port;
    },
  };
}

/**
 * Aggregate `llm-usage.jsonl` into the exact `usage.json` schema expected by `harness/usage.py`.
 */
export function buildUsageJsonFromLogs({ usageLogPath, workspacePath, outPath } = {}) {
  const models = {};
  let totalOkRequests = 0;

  if (usageLogPath && fs.existsSync(usageLogPath)) {
    const lines = fs.readFileSync(usageLogPath, 'utf8').split('\n').filter((l) => l.trim().length > 0);
    for (const line of lines) {
      const rec = JSON.parse(line);
      if (rec.status !== 200 || !rec.requestedModel) continue;
      totalOkRequests += 1;
      const model = rec.requestedModel;
      const ts = rec.timestamp || new Date().toISOString();
      const input = Math.max(0, Number(rec.inputTokens || 0) - Number(rec.cachedInputTokens || 0));
      const cached = Math.max(0, Number(rec.cachedInputTokens || 0));
      const output = Math.max(0, Number(rec.outputTokens || 0));

      if (!models[model]) {
        models[model] = {
          input: 0,
          cache_write: 0,
          cache_read: 0,
          output: 0,
          first: ts,
          last: ts,
          sessions: 1,
        };
      }
      const entry = models[model];
      entry.input += input;
      entry.cache_read += cached;
      entry.output += output;
      if (ts < entry.first) entry.first = ts;
      if (ts > entry.last) entry.last = ts;
    }
  }

  const doc = {
    workspace: path.resolve(workspacePath || '.'),
    sessions: totalOkRequests > 0 ? Object.keys(models).length : 0,
    models,
  };

  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }
  return doc;
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k.startsWith('--')) {
      const name = k.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      out[name] = val;
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args['export-usage']) {
    const doc = buildUsageJsonFromLogs({
      usageLogPath: args['usage-log'] || '../logs/llm-usage.jsonl',
      workspacePath: args.workspace || '.',
      outPath: args['export-usage'],
    });
    process.stdout.write(`Wrote ${args['export-usage']} (${Object.keys(doc.models).length} models)\n`);
  } else {
    const proxy = createLlmProxyServer({
      configPath: args.config || 'upstreams.example.json',
      usageLogPath: args['usage-log'] || '../logs/llm-usage.jsonl',
      host: args.host || '127.0.0.1',
      port: Number(args.port || 8080),
    });
    const actualPort = await proxy.start();
    process.stdout.write(`[llm-proxy] Listening on http://${args.host || '127.0.0.1'}:${actualPort}/v1\n`);
  }
}
