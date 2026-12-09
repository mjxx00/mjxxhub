'use strict';

/**
 * 响应解析层：把三套互不相同的响应形状归一成 { text, reasoning, usage, id }。
 *
 * 这里是 v0.1 最严重 bug 的所在：原实现只认 chat/completions 的形状，
 * 于是 Responses 协议的每一个响应都被判成「空 content」，
 * 被上层记成「能力异常」——也就是凭空造出一条假证据。
 *
 * 因此本文件的核心职责是：宁可明确报 unsupported（解析不了），
 * 也不要静默返回 null/'' 冒充「模型没输出」。
 *
 * 协议不靠调用方声明，而是按响应自身的形状识别：声明错了也能解析对。
 */

/** 提取正文。返回 { text } 或 { text: undefined, unsupported: true }。 */
function extractText(json) {
  if (!json || typeof json !== 'object') return { text: undefined, unsupported: true };

  // OpenAI Chat Completions
  if (Array.isArray(json.choices)) {
    const choice = json.choices[0];
    const msg = choice && choice.message;
    if (msg) {
      if (typeof msg.content === 'string') return { text: msg.content };
      if (Array.isArray(msg.content)) {
        const joined = msg.content
          .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
          .join('');
        return { text: joined };
      }
      if (msg.content === null) return { text: '' };
    }
    if (choice && typeof choice.text === 'string') return { text: choice.text };
  }

  // OpenAI Responses：正文在 output[].content[]，块的 type 为 output_text
  if (Array.isArray(json.output)) {
    const parts = [];
    for (const item of json.output) {
      if (!item || item.type !== 'message' || !Array.isArray(item.content)) continue;
      for (const c of item.content) {
        if (c && (c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string') parts.push(c.text);
      }
    }
    if (parts.length) return { text: parts.join('') };
    if (typeof json.output_text === 'string') return { text: json.output_text };
    // 有 output 但没有任何 message 正文 => 确实没输出正文（例如只有 reasoning）
    return { text: '' };
  }
  if (typeof json.output_text === 'string') return { text: json.output_text };

  // Anthropic Messages：content 是块数组
  if (Array.isArray(json.content)) {
    const texts = json.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text);
    if (texts.length) return { text: texts.join('') };
    return { text: '' };
  }

  // Gemini 原生 generateContent（脚本不直接支持该协议，但经代理拿到该形状时也能读）
  if (Array.isArray(json.candidates)) {
    const cand = json.candidates[0];
    const parts = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
    const texts = parts.filter((p) => p && typeof p.text === 'string').map((p) => p.text);
    if (texts.length) return { text: texts.join('') };
    return { text: '' };
  }

  return { text: undefined, unsupported: true };
}

/** 提取推理链长度（字符数）。没有推理内容返回 0；形状完全不认识返回 undefined。 */
function extractReasoningLength(json) {
  if (!json || typeof json !== 'object') return undefined;
  let total = 0;
  let sawKnownShape = false;

  // Chat Completions 风格
  const msg = json.choices && json.choices[0] && json.choices[0].message;
  if (msg) {
    sawKnownShape = true;
    for (const key of ['reasoning_content', 'reasoning', 'thinking']) {
      const v = msg[key];
      if (typeof v === 'string') total += v.length;
      else if (v && typeof v.content === 'string') total += v.content.length;
    }
  }

  // Responses 风格：output[].type === 'reasoning'，正文在 summary[] 或 content[]
  if (Array.isArray(json.output)) {
    sawKnownShape = true;
    for (const item of json.output) {
      if (!item || item.type !== 'reasoning') continue;
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (s && typeof s.text === 'string') total += s.text.length;
        }
      }
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c && typeof c.text === 'string') total += c.text.length;
        }
      }
      if (typeof item.encrypted_content === 'string') total += item.encrypted_content.length;
    }
  }

  // Anthropic 风格
  if (Array.isArray(json.content)) {
    sawKnownShape = true;
    for (const b of json.content) {
      if (!b) continue;
      if (b.type === 'thinking' && typeof b.thinking === 'string') total += b.thinking.length;
      else if (b.type === 'redacted_thinking' && typeof b.data === 'string') total += b.data.length;
    }
  }

  return sawKnownShape ? total : undefined;
}

/** 归一 usage 为统一的整数计数（不同协议字段名不同）。 */
function normalizeUsage(json) {
  const u = (json && json.usage) || {};
  const input = u.input_tokens ?? u.prompt_tokens;
  const output = u.output_tokens ?? u.completion_tokens;
  return {
    input: typeof input === 'number' ? input : undefined,
    output: typeof output === 'number' ? output : undefined,
    raw: u,
  };
}

function extractId(json) {
  return json && typeof json.id === 'string' ? json.id : '';
}

function extractModel(json) {
  if (!json) return undefined;
  if (typeof json.model === 'string') return json.model;
  if (typeof json.model === 'object' && json.model && typeof json.model.name === 'string') return json.model.name;
  return undefined;
}

/** 一次性归一。调用方必须先确认 classify().ok 为真，否则 text 无意义。 */
function normalize(json) {
  const text = extractText(json);
  return {
    text: text.text,
    textUnsupported: Boolean(text.unsupported),
    reasoningLength: extractReasoningLength(json),
    usage: normalizeUsage(json),
    id: extractId(json),
    model: extractModel(json),
  };
}

/** id 指纹分类。宁可多分一类，也不让未知形状混进已知类里。 */
function idKind(id) {
  if (!id) return 'none';
  if (/^chatcmpl-\d{14}-/.test(id)) return 'chatcmpl-datetime';
  if (/^chatcmpl-/i.test(id)) return 'chatcmpl';
  if (/^msg_/.test(id)) return 'anthropic-msg';
  if (/^resp_/.test(id)) return 'openai-resp';
  if (/^gen-/.test(id)) return 'gen';
  if (/^[0-9a-f]{32,}$/i.test(id)) return 'hex32';
  if (/^gw-/.test(id)) return 'gw';
  return 'other';
}

/** usage 结构签名：不同实现对 details 字段的取舍不同，区分度很高。 */
function usageSignature(json) {
  const u = (json && json.usage) || {};
  const keys = (o) => Object.keys(o || {}).sort().join('+');
  const parts = [];
  const cd = keys(u.completion_tokens_details);
  const pd = keys(u.prompt_tokens_details);
  const od = keys(u.output_tokens_details);
  const idd = keys(u.input_tokens_details);
  if (cd) parts.push('cd=' + cd);
  if (pd) parts.push('pd=' + pd);
  if (od) parts.push('od=' + od);
  if (idd) parts.push('id=' + idd);
  if (!parts.length) parts.push('flat');
  if (json && json.service_tier !== undefined) parts.push('service_tier');
  if (json && json.metadata && json.metadata.weight_version !== undefined) parts.push('weight_version');
  return parts.join('|');
}

module.exports = {
  extractText,
  extractReasoningLength,
  normalizeUsage,
  extractId,
  extractModel,
  normalize,
  idKind,
  usageSignature,
};
