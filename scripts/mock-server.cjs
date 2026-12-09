#!/usr/bin/env node
'use strict';

/**
 * 本地假网关：让 probe.cjs 的每个关键分支都能离线验证，不需要任何真实 Key。
 *
 * 端点：
 *   POST /v1/chat/completions   三种 id 格式轮转 + usage 结构差异（模拟混池）
 *   POST /v1/responses          真实 Responses 形状（output[] / output_text）
 *   POST /v1/messages           Anthropic 形状（content[] + thinking 块）
 *   POST /v1/unauthorized/*     401
 *   POST /v1/ratelimit/*        429（首次）/ 200（重试后成功）
 *   POST /v1/garbage/*          200 但非 JSON
 *   GET  /v1/models             模型清单
 *
 * 用法：
 *   node scripts/mock-server.cjs [--port 8787]
 *   然后：node scripts/probe.cjs --base http://127.0.0.1:8787/v1 --key-env MOCK_KEY --model mock-model --n 6
 */

const http = require('node:http');

const ID_STYLES = ['chatcmpl-hex', 'chatcmpl-datetime', 'hex32'];
let counter = 0;
const rateLimitSeen = new Set();

function hex(n) {
  return Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
}

function idFor(style) {
  if (style === 'chatcmpl-datetime') return 'chatcmpl-20261209170000-' + hex(32);
  if (style === 'hex32') return hex(32) + hex(16);
  return 'chatcmpl-' + hex(24);
}

const USAGE_STYLES = [
  { completion_tokens_details: { reasoning_tokens: 0 } },
  {
    completion_tokens_details: {
      reasoning_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
  },
];

function chatBody() {
  const idx = counter++;
  const style = ID_STYLES[idx % ID_STYLES.length];
  const usage = USAGE_STYLES[idx % USAGE_STYLES.length];
  return {
    id: idFor(style),
    object: 'chat.completion',
    model: 'mock-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'mock 回答 ' + idx }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14, ...usage },
    service_tier: 'default',
  };
}

function responsesBody() {
  const idx = counter++;
  return {
    id: 'resp_' + hex(20),
    object: 'response',
    model: 'mock-model',
    output: [
      { type: 'reasoning', id: 'rs_' + hex(8), summary: [{ type: 'summary_text', text: '先想一想这个问题。' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'mock responses 正文 ' + idx, annotations: [] }],
      },
    ],
    usage: { input_tokens: 9, output_tokens: 12, output_tokens_details: { reasoning_tokens: 8 } },
  };
}

function anthropicBody() {
  counter++;
  return {
    id: 'msg_' + hex(20),
    type: 'message',
    role: 'assistant',
    model: 'mock-model',
    content: [
      { type: 'thinking', thinking: '内部推理若干字符' },
      { type: 'text', text: 'mock anthropic 正文' },
    ],
    usage: { input_tokens: 9, output_tokens: 12 },
  };
}

function send(res, status, obj, headers = {}) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': typeof obj === 'string' ? 'text/plain' : 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function createServer() {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = req.url || '';
      const pathName = url.split('?')[0];

      if (req.method === 'GET' && pathName === '/v1/models') {
        return send(res, 200, { object: 'list', data: [{ id: 'mock-model', object: 'model' }] });
      }

      if (pathName.startsWith('/v1/unauthorized/')) {
        return send(res, 401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } });
      }

      if (pathName.startsWith('/v1/ratelimit/')) {
        if (!rateLimitSeen.has(pathName)) {
          rateLimitSeen.add(pathName);
          return send(res, 429, { error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } }, { 'retry-after': '0' });
        }
        return send(res, 200, chatBody());
      }

      if (pathName.startsWith('/v1/garbage/')) {
        return send(res, 200, '<<not json at all>>');
      }

      if (pathName === '/v1/chat/completions') return send(res, 200, chatBody());
      if (pathName === '/v1/responses') return send(res, 200, responsesBody());
      if (pathName === '/v1/messages') return send(res, 200, anthropicBody());

      return send(res, 404, { error: { message: 'not found: ' + pathName } });
    });
  });
}

if (require.main === module) {
  const portArg = process.argv.indexOf('--port');
  const port = portArg > -1 ? Number(process.argv[portArg + 1]) : 8787;
  const server = createServer();
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`mock gateway listening on http://127.0.0.1:${port}/v1\n`);
    process.stdout.write(`try: MOCK_KEY=k node scripts/probe.cjs --base http://127.0.0.1:${port}/v1 --key-env MOCK_KEY --model mock-model --n 6\n`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

module.exports = { createServer };
