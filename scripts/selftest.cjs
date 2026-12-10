#!/usr/bin/env node
'use strict';

/**
 * 离线自测：不需要任何真实 API Key，也不需要外网。
 *
 * 覆盖 v0.1 的三个致命 bug，以及几条容易回归的边界：
 *   1. 带端口的 baseURL 能正常连上（v0.1: ENOTFOUND）
 *   2. Responses 协议能解析出正文与推理长度（v0.1: 全 null → 误判「能力异常」）
 *   3. 401/429/非 JSON 不被当成模型作答（v0.1: error.message 当正文）
 *   4. anthropic base 带不带 /v1 都不会拼出 /v1/v1/messages
 *   5. http（非 https）地址可用
 *   6. 混池判据看 (id 格式, usage 结构) 组合，而非只看 id 格式
 *   7. 命名检查能命中带前缀的超前版本号，且不误报官方日期后缀
 *   8. SKILL.md 结构校验器能拒绝各种坏 frontmatter（否则它会静默失效）
 *
 * 用法: node scripts/selftest.cjs
 * 退出码 0 = 全过。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const H = require('./lib/http.cjs');
const P = require('./lib/parse.cjs');
const { checkNaming } = require('./lib/naming.cjs');
const { createServer } = require('./mock-server.cjs');
const { validateSkill } = require('./lint-skill.cjs');

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`  ✓ ${name}\n`);
  } catch (e) {
    failures.push({ name, error: e });
    process.stdout.write(`  ✗ ${name}\n      ${e.message}\n`);
  }
}

// ---------------------------------------------------------------- 纯函数

async function pureTests() {
  process.stdout.write('\n[单元] 地址与请求构造\n');

  await test('baseURL 缺 /v1 时自动补全', () => {
    assert.strictEqual(H.endpointFor('https://api.example.ai', 'completions'), 'https://api.example.ai/v1/chat/completions');
    assert.strictEqual(H.endpointFor('https://api.example.ai/v1', 'completions'), 'https://api.example.ai/v1/chat/completions');
    assert.strictEqual(H.endpointFor('https://api.example.ai/v1/', 'completions'), 'https://api.example.ai/v1/chat/completions');
  });

  await test('anthropic 带不带 /v1 都不产生 /v1/v1/messages', () => {
    assert.strictEqual(H.endpointFor('https://api.anthropic.com', 'anthropic'), 'https://api.anthropic.com/v1/messages');
    assert.strictEqual(H.endpointFor('https://api.anthropic.com/v1', 'anthropic'), 'https://api.anthropic.com/v1/messages');
    assert.ok(!H.endpointFor('https://api.anthropic.com/v1', 'anthropic').includes('/v1/v1'));
  });

  await test('base 带额外路径段时不重复追加 /v1', () => {
    // 有版本段：不追加
    assert.strictEqual(H.endpointFor('https://x.ai/api/openai/v1', 'completions'), 'https://x.ai/api/openai/v1/chat/completions');
    assert.strictEqual(H.endpointFor('https://x.ai/v1/unauthorized', 'completions'), 'https://x.ai/v1/unauthorized/chat/completions');
    // 无版本段：追加
    assert.strictEqual(H.endpointFor('https://x.ai/api/openai', 'completions'), 'https://x.ai/api/openai/v1/chat/completions');
  });

  await test('anthropic 用 x-api-key，其余用 Bearer', () => {
    assert.strictEqual(H.headersFor('anthropic', 'k')['x-api-key'], 'k');
    assert.ok(!('Authorization' in H.headersFor('anthropic', 'k')));
    assert.strictEqual(H.headersFor('completions', 'k').Authorization, 'Bearer k');
    assert.strictEqual(H.headersFor('responses', 'k').Authorization, 'Bearer k');
  });

  await test('max_tokens 字段名可切换', () => {
    assert.ok('max_tokens' in H.buildBody('completions', 'm', 'p', 10, 'max_tokens'));
    assert.ok('max_completion_tokens' in H.buildBody('completions', 'm', 'p', 10, 'max_completion_tokens'));
    assert.ok('max_output_tokens' in H.buildBody('responses', 'm', 'p', 10, 'max_tokens'));
    assert.ok('max_tokens' in H.buildBody('anthropic', 'm', 'p', 10, 'max_tokens'));
  });

  await test('redactUrl 去掉 query（避免把临时凭证写进报告）', () => {
    assert.strictEqual(H.redactUrl('https://x.ai/v1?key=secret'), 'https://x.ai/v1');
  });
}

async function parseTests() {
  process.stdout.write('\n[单元] 响应解析\n');

  await test('Chat Completions 正文与推理', () => {
    const n = P.normalize({
      id: 'chatcmpl-abc',
      choices: [{ message: { content: '答案', reasoning_content: '推理链' } }],
    });
    assert.strictEqual(n.text, '答案');
    assert.strictEqual(n.reasoningLength, 3);
  });

  await test('content 为 null 时判为空正文，而不是解析失败', () => {
    const n = P.normalize({ id: 'x', choices: [{ message: { content: null, reasoning_content: 'abc' } }] });
    assert.strictEqual(n.text, '');
    assert.strictEqual(n.reasoningLength, 3);
  });

  await test('Responses 协议解析 output[].content[].text', () => {
    const n = P.normalize({
      id: 'resp_1',
      object: 'response',
      output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: '想一下' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '正文在此' }] },
      ],
      usage: { input_tokens: 1, output_tokens: 2 },
    });
    assert.strictEqual(n.text, '正文在此', 'Responses 正文必须能解析（v0.1 的致命 bug）');
    assert.strictEqual(n.reasoningLength, 3, 'Responses 推理长度必须能解析');
    assert.strictEqual(n.usage.input, 1);
    assert.strictEqual(n.usage.output, 2);
  });

  await test('Anthropic 协议只取 text 块，thinking 计入推理', () => {
    const n = P.normalize({
      id: 'msg_1',
      content: [{ type: 'thinking', thinking: '12345' }, { type: 'text', text: '正文' }],
      usage: { input_tokens: 3, output_tokens: 4 },
    });
    assert.strictEqual(n.text, '正文');
    assert.strictEqual(n.reasoningLength, 5);
    assert.strictEqual(n.usage.input, 3);
  });

  await test('未知形状返回 unsupported，而不是假装空正文', () => {
    const r = P.extractText({ weird: true });
    assert.strictEqual(r.text, undefined);
    assert.strictEqual(r.unsupported, true);
  });

  await test('idKind 区分已知格式', () => {
    assert.strictEqual(P.idKind('chatcmpl-20261209170000-abc'), 'chatcmpl-datetime');
    assert.strictEqual(P.idKind('msg_abc'), 'anthropic-msg');
    assert.strictEqual(P.idKind('resp_abc'), 'openai-resp');
    assert.strictEqual(P.idKind('0123456789abcdef0123456789abcdef'), 'hex32');
    assert.strictEqual(P.idKind(''), 'none');
  });
}

async function namingTests() {
  process.stdout.write('\n[单元] 命名检查\n');

  await test('命中带前缀的超前版本号', () => {
    const r = checkNaming('anthropic/claude-opus-5');
    assert.ok(r.issues.some((i) => i.kind === 'overreach'), '带前缀也要命中（v0.1 用 ^ 锚定会漏）');
  });

  await test('官方日期后缀不判为伪造（v0.1 会误报）', () => {
    const r = checkNaming('claude-3-5-sonnet-20241022');
    assert.ok(!r.issues.some((i) => i.kind === 'spelling'), '不应报拼写');
    assert.ok(!r.issues.some((i) => i.kind === 'overreach'), '不应报超前版本');
  });

  await test('规范的模型 id 不报任何异常', () => {
    assert.deepStrictEqual(checkNaming('deepseek-chat').issues, []);
    assert.deepStrictEqual(checkNaming('gpt-4o-mini').issues, []);
  });

  await test('拼写不规范能被发现', () => {
    assert.ok(checkNaming('Deepseek-v3').issues.some((i) => i.kind === 'spelling'));
    assert.ok(checkNaming('Gpt-4o').issues.some((i) => i.kind === 'spelling'));
  });
}

// ---------------------------------------------------------------- 集成

async function integrationTests(port) {
  const base = `http://127.0.0.1:${port}/v1`;
  process.stdout.write('\n[集成] 真实 HTTP 往返（含端口、http 协议）\n');

  await test('带端口的 baseURL 能连通（v0.1: ENOTFOUND）', async () => {
    const res = await H.request(`${base}/chat/completions`, {
      headers: H.headersFor('completions', 'k'),
      body: H.buildBody('completions', 'mock-model', 'hi', 16),
    });
    assert.strictEqual(res.status, 200, `期望 200，得到 ${res.status} ${res.body}`);
    const json = H.parseJson(res.body);
    assert.ok(json && json.choices, '应能解析 JSON 响应');
  });

  await test('responses 协议端到端能取到正文', async () => {
    const res = await H.request(`${base}/responses`, {
      headers: H.headersFor('responses', 'k'),
      body: H.buildBody('responses', 'mock-model', 'hi', 16),
    });
    const json = H.parseJson(res.body);
    const n = P.normalize(json);
    assert.strictEqual(res.status, 200);
    assert.ok(n.text && n.text.length > 0, 'Responses 端到端必须拿到正文');
    assert.ok(n.reasoningLength > 0, 'Responses 端到端必须拿到推理长度');
  });

  await test('anthropic 协议端到端', async () => {
    const res = await H.request(`${base}/messages`, {
      headers: H.headersFor('anthropic', 'k'),
      body: H.buildBody('anthropic', 'mock-model', 'hi', 16),
    });
    assert.strictEqual(res.status, 200, `期望 200，得到 ${res.status}`);
    const n = P.normalize(H.parseJson(res.body));
    assert.strictEqual(n.text, 'mock anthropic 正文');
  });

  await test('401 被判为失败，且正文不会变成 error.message（v0.1 的 bug）', async () => {
    const res = await H.request(`${base}/unauthorized/x`, {
      headers: H.headersFor('completions', 'k'),
      body: H.buildBody('completions', 'm', 'hi', 16),
    });
    const json = H.parseJson(res.body);
    const verdict = H.classify(res, json);
    assert.strictEqual(verdict.ok, false, '401 必须判为失败');
    assert.strictEqual(verdict.reason, 'http_401');
    assert.ok(!H.isRetryable(verdict.reason), '4xx（非 429）不该重试');
  });

  await test('429 标记为可重试，5xx 也可重试', () => {
    assert.ok(H.isRetryable('http_429'));
    assert.ok(H.isRetryable('http_503'));
    assert.ok(!H.isRetryable('http_400'));
    assert.ok(H.isRetryable('timeout'));
  });

  await test('非 JSON 响应被判为 invalid_json', async () => {
    const res = await H.request(`${base}/garbage/x`, {
      headers: H.headersFor('completions', 'k'),
      body: H.buildBody('completions', 'm', 'hi', 16),
    });
    const verdict = H.classify(res, H.parseJson(res.body));
    assert.strictEqual(verdict.ok, false);
    assert.strictEqual(verdict.reason, 'invalid_json');
  });

  await test('混池指纹可被 (id 格式, usage 结构) 组合识别', async () => {
    const seen = new Set();
    for (let i = 0; i < 6; i++) {
      const res = await H.request(`${base}/chat/completions`, {
        headers: H.headersFor('completions', 'k'),
        body: H.buildBody('completions', 'mock-model', '1+1=?', 16),
      });
      const json = H.parseJson(res.body);
      const n = P.normalize(json);
      seen.add(`${P.idKind(n.id)} || ${P.usageSignature(json)}`);
    }
    assert.ok(seen.size > 1, `6 次采样应出现多种指纹，实际 ${seen.size} 种`);
  });

  await test('mock /v1/models 可用', async () => {
    const res = await H.request(`${base}/models`, {
      method: 'GET',
      headers: H.headersFor('completions', 'k'),
    });
    assert.strictEqual(res.status, 200);
    const json = H.parseJson(res.body);
    assert.ok(Array.isArray(json.data));
  });
}

// ---------------------------------------------------------------- SKILL.md 校验

async function skillLintTests() {
  process.stdout.write('\n[单元] SKILL.md 结构校验\n');

  /** 在临时目录里造一个技能，跑校验，然后清理。 */
  function withTempSkill(body, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-lint-'));
    try {
      fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8');
      return fn(validateSkill(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const goodDesc = '判断某个 AI 模型是否货真价实，还是被改名降级冒充的旧模型，适用于任何可 HTTP 调用的模型。';
  const good = (extra = '') => `---\nname: model-check\ndescription: ${goodDesc}\n---\n正文\n${extra}`;

  await test('合规的技能通过校验', () => {
    withTempSkill(good(), (r) => {
      assert.strictEqual(r.ok, true, '应通过，实际问题: ' + r.problems.join('; '));
    });
  });

  await test('拒绝缺失 frontmatter', () => {
    withTempSkill('# 没有 frontmatter\n', (r) => {
      assert.strictEqual(r.ok, false);
      assert.ok(r.problems.some((p) => /frontmatter/i.test(p)));
    });
  });

  await test('拒绝非 kebab-case 的 name', () => {
    withTempSkill('---\nname: Model_Check\ndescription: ' + goodDesc + '\n---\n', (r) => {
      assert.strictEqual(r.ok, false);
      assert.ok(r.problems.some((p) => /kebab-case/i.test(p)), '应报 kebab-case');
    });
  });

  await test('拒绝缺失 description', () => {
    withTempSkill('---\nname: model-check\n---\n', (r) => {
      assert.strictEqual(r.ok, false);
      assert.ok(r.problems.some((p) => /description/.test(p)));
    });
  });

  await test('拒绝 description 含尖括号', () => {
    withTempSkill('---\nname: model-check\ndescription: 判断模型是否 <真> 的取证工具，这段描述足够长以满足最小长度建议值。\n---\n', (r) => {
      assert.strictEqual(r.ok, false);
      assert.ok(r.problems.some((p) => /尖括号/.test(p)));
    });
  });

  await test('拒绝超过 500 字符的 description', () => {
    withTempSkill('---\nname: model-check\ndescription: ' + '很'.repeat(600) + '\n---\n', (r) => {
      assert.strictEqual(r.ok, false);
      assert.ok(r.problems.some((p) => /500/.test(p)));
    });
  });

  await test('拒绝引用不存在的文件', () => {
    withTempSkill(good('见 `references/nonexistent.md`\n'), (r) => {
      assert.strictEqual(r.ok, false);
      assert.ok(r.problems.some((p) => /不存在的文件/.test(p)));
    });
  });

  await test('拒绝带 BOM 的 SKILL.md（会静默失效）', () => {
    withTempSkill('\uFEFF' + good(), (r) => {
      assert.strictEqual(r.ok, false);
      assert.ok(r.problems.some((p) => /BOM/i.test(p)));
    });
  });

  await test('拒绝嵌套 SKILL.md', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-nested-'));
    try {
      fs.writeFileSync(path.join(dir, 'SKILL.md'), good(), 'utf8');
      fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'sub', 'SKILL.md'), good(), 'utf8');
      const r = validateSkill(dir);
      assert.strictEqual(r.ok, false);
      assert.ok(r.problems.some((p) => /嵌套/.test(p)), '应报嵌套');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('本仓库自身通过校验', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const r = validateSkill(repoRoot);
    assert.strictEqual(r.ok, true, '仓库 SKILL.md 不合规: ' + r.problems.join('; '));
  });
}

// ---------------------------------------------------------------- 入口

async function main() {
  process.stdout.write(`model-check selftest (node ${process.version})\n`);

  await pureTests();
  await parseTests();
  await namingTests();
  await skillLintTests();

  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    await integrationTests(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  process.stdout.write(`\n结果：${passed} 通过，${failures.length} 失败\n`);
  if (failures.length) {
    for (const f of failures) {
      process.stdout.write(`\n[${f.name}]\n${f.error.stack}\n`);
    }
    process.exit(1);
  }
  process.stdout.write('全部通过。\n');
}

main().catch((e) => {
  process.stderr.write('selftest 崩溃: ' + (e && e.stack ? e.stack : e) + '\n');
  process.exit(1);
});
