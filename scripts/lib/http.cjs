'use strict';

/**
 * HTTP 层：只负责「发一次请求并如实回报」，不解释业务含义。
 *
 * 设计要点（v0.1 的三个 bug 都出在这一层）：
 * 1. 用 hostname + port 分离拼装，而不是把 url.host 当主机名 —— 否则带端口的地址必然 ENOTFOUND。
 * 2. 按 url.protocol 选 http / https —— 否则本地网关与自建中转无法取证。
 * 3. 不改写 status —— 2xx / 4xx / 5xx / 网络错误必须能被上层区分，
 *    绝不允许把 401 的 error.message 当成模型的回答。
 */

const http = require('node:http');
const https = require('node:https');

const DEFAULT_TIMEOUT_MS = 120000;

/** 去掉末尾斜杠；如果只有 origin 没有路径，补 /v1（绝大多数 OpenAI 兼容服务与中转站如此）。 */
function normalizeBase(base) {
  const b = String(base || '').trim().replace(/\/+$/, '');
  if (!b) throw new Error('baseURL 为空');
  const u = new URL(b);
  if (u.pathname === '' || u.pathname === '/') {
    return u.origin + '/v1';
  }
  return b;
}

/**
 * 拼出完整请求地址。
 * base 可能已含 /v1，也可能带额外路径段（如 /api/openai/v1 或 /v1/unauthorized）。
 * 判断依据是「路径里是否已经出现过版本段」，出现过就不再追加，
 * 避免拼出 /v1/v1/chat/completions 这类必然 404 的地址。
 */
function endpointFor(base, protocol) {
  const b = normalizeBase(base);
  const pathPart = new URL(b).pathname;
  const hasVersionSegment = /\/v\d+(?:[a-z0-9.-]*)?(?:\/|$)/i.test(pathPart);
  const prefix = hasVersionSegment ? b : b + '/v1';
  if (protocol === 'anthropic') return prefix + '/messages';
  if (protocol === 'responses') return prefix + '/responses';
  return prefix + '/chat/completions';
}

/** 三种协议的鉴权头。 */
function headersFor(protocol, apiKey) {
  const base = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (protocol === 'anthropic') {
    return { ...base, 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  }
  return { ...base, Authorization: 'Bearer ' + apiKey };
}

/**
 * 三种协议的请求体。
 * maxTokensParam 用于兼容只认 max_completion_tokens 的服务端。
 */
function buildBody(protocol, model, prompt, maxTokens, maxTokensParam) {
  if (protocol === 'anthropic') {
    return { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] };
  }
  if (protocol === 'responses') {
    return { model, input: prompt, max_output_tokens: maxTokens };
  }
  return { model, [maxTokensParam || 'max_tokens']: maxTokens, messages: [{ role: 'user', content: prompt }] };
}

/** 日志里展示的地址，去掉 query（部分中转站会把临时凭证放在 query 上）。 */
function redactUrl(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return String(url);
  }
}

/**
 * 发一次请求。永不 throw：所有失败都变成带 status 标记的普通返回值，
 * 这样上层可以统一处理，也不会因为个别请求炸掉整轮取证。
 */
function request(url, options = {}) {
  const {
    method = 'POST',
    headers = {},
    body = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let u;
    try {
      u = new URL(url);
    } catch (e) {
      finish({ status: 'ERR', code: 'BAD_URL', body: e.message, headers: {}, url, kind: 'network' });
      return;
    }

    const transport = u.protocol === 'http:' ? http : https;
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const finalHeaders = { ...headers };
    if (payload != null) finalHeaders['Content-Length'] = Buffer.byteLength(payload);

    const req = transport.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method,
        headers: finalHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => finish({
          status: res.statusCode,
          headers: res.headers || {},
          body: data,
          url,
          kind: 'http',
        }));
        res.on('error', (e) => finish({
          status: 'ERR', code: e.code || 'RESPONSE_ERROR', body: e.message, headers: {}, url, kind: 'network',
        }));
      },
    );

    req.on('error', (e) => finish({
      status: 'ERR', code: e.code || 'REQUEST_ERROR', body: e.message, headers: {}, url, kind: 'network',
    }));
    req.on('timeout', () => {
      req.destroy();
      finish({ status: 'TIMEOUT', code: 'TIMEOUT', body: '', headers: {}, url, kind: 'timeout' });
    });

    if (payload != null) req.write(payload);
    req.end();
  });
}

function parseJson(text) {
  if (typeof text !== 'string' || text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 把一次响应归为「可用」或「不可用」，并给出人读的理由。
 * 只有 ok === true 的结果才允许进入能力/指纹统计 —— 这是避免把 HTTP 错误
 * 误判成「模型能力异常」的唯一闸门。
 */
function classify(result, json) {
  if (result.status === 'TIMEOUT') {
    return { ok: false, reason: 'timeout', detail: `超过 ${result.timeoutMs || ''}ms 无响应`.trim() };
  }
  if (result.status === 'ERR') {
    return { ok: false, reason: 'network', detail: `${result.code || 'ERROR'}: ${String(result.body).slice(0, 200)}` };
  }
  if (typeof result.status === 'number' && result.status >= 400) {
    const msg = json && json.error ? (json.error.message || json.error.code || '') : String(result.body).slice(0, 200);
    return { ok: false, reason: 'http_' + result.status, detail: String(msg).slice(0, 300) };
  }
  if (json && json.error) {
    const msg = json.error.message || json.error.code || JSON.stringify(json.error).slice(0, 200);
    return { ok: false, reason: 'api_error', detail: String(msg).slice(0, 300) };
  }
  if (!json) {
    return { ok: false, reason: 'invalid_json', detail: String(result.body).slice(0, 200) };
  }
  return { ok: true, reason: 'ok', detail: '' };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 429 / 5xx / 超时 / 网络错误才重试；4xx（除 429）是确定性失败，重试没有意义。 */
function isRetryable(reason) {
  if (reason === 'timeout' || reason === 'network') return true;
  if (reason === 'http_429') return true;
  if (/^http_5\d\d$/.test(reason)) return true;
  return false;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  normalizeBase,
  endpointFor,
  headersFor,
  buildBody,
  redactUrl,
  request,
  parseJson,
  classify,
  isRetryable,
  sleep,
};
