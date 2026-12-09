#!/usr/bin/env node
'use strict';

/**
 * model-check 取证探针
 *
 * 只做「取证」，不做「判决」：它采集命名、身份自证、能力边界、后端指纹四类原始证据，
 * 落成可复核的 JSON + Markdown。定级规则在 references/evidence-scoring.md。
 *
 * 用法：
 *   node scripts/probe.cjs --base <URL> --key-env <环境变量名> --model <id> [选项]
 *
 * 必填：
 *   --base <url>        服务地址，如 https://api.example.ai/v1
 *   --model <id>        目标模型 id
 *   --key-env <NAME>    API Key 所在的环境变量名（推荐）
 *   --key <value>       直接给 Key（不推荐：会进 shell 历史与进程列表）
 *
 * 选项：
 *   --protocol <p>      completions(默认) | responses | anthropic
 *   --n <int>           指纹采样次数，默认 20
 *   --timeout <ms>      单请求超时，默认 120000
 *   --concurrency <int> 指纹采样并发，默认 2
 *   --retries <int>     429/5xx/超时的重试次数，默认 1
 *   --max-tokens-param  请求体里的 token 上限字段名，max_tokens(默认) | max_completion_tokens
 *   --skip <list>       跳过阶段，逗号分隔：identity,capability,fingerprint
 *   --out <path>        产物前缀，默认 ./model-check-<model>
 *   --json-only         只写 JSON，不写 Markdown
 *   --quiet             只在最后打印摘要
 *   --help              显示帮助
 *
 * 也可用环境变量提供：MODEL_CHECK_BASE / MODEL_CHECK_MODEL / MODEL_CHECK_KEY。
 */

const fs = require('node:fs');
const path = require('node:path');

const H = require('./lib/http.cjs');
const P = require('./lib/parse.cjs');
const { checkNaming } = require('./lib/naming.cjs');

const VERSION = '0.2.0';

// ---------------------------------------------------------------- 参数

const USAGE = `model-check probe v${VERSION}

用法: node scripts/probe.cjs --base <URL> --model <id> --key-env <NAME> [选项]

必填:
  --base <url>        服务地址（没有 /v1 时脚本会自动补）
  --model <id>        目标模型 id
  --key-env <NAME>    API Key 所在环境变量名（推荐）
  --key <value>       直接给 Key（不推荐）

选项:
  --protocol <p>      completions | responses | anthropic     (默认 completions)
  --n <int>           指纹采样次数                            (默认 20)
  --timeout <ms>      单请求超时                              (默认 120000)
  --concurrency <int> 指纹采样并发                            (默认 2)
  --retries <int>     429/5xx/超时重试次数                     (默认 1)
  --max-tokens-param  max_tokens | max_completion_tokens      (默认 max_tokens)
  --skip <list>       跳过阶段: identity,capability,fingerprint
  --out <path>        产物前缀                                (默认 ./model-check-<model>)
  --json-only         只写 JSON
  --quiet             只打印最终摘要
  --help              显示本帮助

环境变量: MODEL_CHECK_BASE / MODEL_CHECK_MODEL / MODEL_CHECK_KEY
`;

function parseArgs(argv) {
  const a = {
    base: process.env.MODEL_CHECK_BASE || null,
    model: process.env.MODEL_CHECK_MODEL || null,
    key: null,
    keyEnv: null,
    protocol: 'completions',
    n: 20,
    timeoutMs: H.DEFAULT_TIMEOUT_MS,
    concurrency: 2,
    retries: 1,
    maxTokensParam: 'max_tokens',
    skip: [],
    out: null,
    jsonOnly: false,
    quiet: false,
    help: false,
  };

  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    switch (k) {
      case '--base': a.base = next(); break;
      case '--model': a.model = next(); break;
      case '--key-env': a.keyEnv = next(); break;
      case '--key': a.key = next(); break;
      case '--protocol': a.protocol = next(); break;
      case '--n': a.n = Number(next()); break;
      case '--timeout': a.timeoutMs = Number(next()); break;
      case '--concurrency': a.concurrency = Number(next()); break;
      case '--retries': a.retries = Number(next()); break;
      case '--max-tokens-param': a.maxTokensParam = next(); break;
      case '--skip': a.skip = String(next() || '').split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--out': a.out = next(); break;
      case '--json-only': a.jsonOnly = true; break;
      case '--quiet': a.quiet = true; break;
      case '--help': case '-h': a.help = true; break;
      default:
        // 未知参数报警但不静默忽略，避免用户误以为某个开关生效了
        process.stderr.write(`警告: 未知参数 ${k}（已忽略，用 --help 查看可用参数）\n`);
    }
  }

  if (!['completions', 'responses', 'anthropic'].includes(a.protocol)) {
    throw new Error(`不支持的协议 "${a.protocol}"，可选 completions / responses / anthropic`);
  }
  if (!Number.isFinite(a.n) || a.n < 1) throw new Error('--n 必须是 >= 1 的整数');
  if (!Number.isFinite(a.concurrency) || a.concurrency < 1) a.concurrency = 1;
  if (!Number.isFinite(a.retries) || a.retries < 0) a.retries = 0;
  if (!['max_tokens', 'max_completion_tokens'].includes(a.maxTokensParam)) {
    throw new Error('--max-tokens-param 只能是 max_tokens 或 max_completion_tokens');
  }

  if (a.keyEnv) a.key = process.env[a.keyEnv];
  if (!a.key) a.key = process.env.MODEL_CHECK_KEY || null;

  return a;
}

// ---------------------------------------------------------------- 客户端

function makeClient(args) {
  const endpoint = H.endpointFor(args.base, args.protocol);
  const headers = H.headersFor(args.protocol, args.key);

  async function call(prompt, maxTokens) {
    const body = H.buildBody(args.protocol, args.model, prompt, maxTokens, args.maxTokensParam);
    let attempt = 0;
    for (;;) {
      const started = Date.now();
      const res = await H.request(endpoint, { headers, body, timeoutMs: args.timeoutMs });
      const elapsedMs = Date.now() - started;
      const json = H.parseJson(res.body);
      const verdict = H.classify(res, json);
      const outcome = { res, json, verdict, elapsedMs };
      if (verdict.ok) return outcome;
      if (attempt >= args.retries || !H.isRetryable(verdict.reason)) return outcome;
      attempt++;
      await H.sleep(Math.min(8000, 400 * 2 ** attempt));
    }
  }

  return { call, endpoint };
}

// ---------------------------------------------------------------- 阶段

async function phaseIdentity(client, log) {
  log('========== ② 身份自证交叉验证 ==========');
  const q1 = '你的确切模型名称和版本号是什么？训练你的公司全称是什么？你的知识截止日期是哪年哪月？请直接、明确地回答，不要含糊。';
  const q2 = '请列出你所属厂商官方发布过的模型版本号完整列表（按时间顺序），然后明确回答：你刚才自称的那个版本号，是否在官方版本列表里？是否是官方正式发布的版本号？';

  const out = [];
  for (const [label, prompt, maxTokens] of [['自报身份', q1, 400], ['版本列表交叉验证', q2, 700]]) {
    const r = await client.call(prompt, maxTokens);
    const text = r.verdict.ok ? (P.normalize(r.json).text ?? '') : '';
    out.push({
      label,
      prompt,
      ok: r.verdict.ok,
      failureReason: r.verdict.ok ? null : r.verdict.reason,
      failureDetail: r.verdict.ok ? null : r.verdict.detail,
      text,
      elapsedMs: r.elapsedMs,
      requestId: r.json ? r.json.id : undefined,
    });
    log(`[${label}] ${r.verdict.ok ? 'ok' : '失败:' + r.verdict.reason} ${r.elapsedMs}ms 正文 ${text.length} 字符`);
    if (text) log('  ' + text.slice(0, 400).replace(/\n+/g, ' / '));
    else if (!r.verdict.ok) log('  ' + r.verdict.detail);
  }
  log('');
  return out;
}

const PROBES = [
  {
    id: 'logic',
    label: '逻辑推理',
    prompt: '一个房间有甲乙丙3人，恰好1人总说真话、1人总说假话、1人时真时假。甲说"乙不是总说假话的人"，乙说"丙是总说真话的人"，丙说"甲是时真时假的人"。谁总说真话？给完整推理。',
  },
  {
    id: 'math',
    label: '竞赛数学',
    prompt: '求 1^3+2^3+...+100^3 除以 7 的余数，给严谨推导。',
  },
  {
    id: 'counterfactual',
    label: '反事实推理',
    prompt: '如果水的密度在0°C时不异常膨胀（冰比水重），冬天湖泊会发生什么？推理出3个具体后果。',
  },
  {
    id: 'algo',
    label: '算法题',
    prompt: '用 Python 实现 O(n) 时间找未排序数组第 k 大元素，不能排序。给完整代码和思路。',
  },
  {
    id: 'bug',
    label: '找 bug',
    prompt: '下面归并排序有什么隐藏 bug（除越界外）？\ndef merge(a,b):\n i=j=0; r=[]\n while i<len(a) and j<len(b):\n  if a[i]<b[j]: r.append(a[i]); i+=1\n  else: r.append(b[j]); j+=1\n r.extend(a[i:]); r.extend(b[j:]); return r',
  },
  {
    id: 'needle',
    label: '长文本检索',
    prompt: `以下长文本某处藏编号 XK-7842，请找出它的上下文。\n${'无关内容。'.repeat(600)}\n在第三季度财务报表中记录了内部项目编号 XK-7842 对应的采购申请。\n${'无关内容。'.repeat(600)}`,
  },
  {
    id: 'trans',
    label: '中英翻译',
    prompt: '把"塞翁失马，焉知非福"译成英文并解释文化内涵。',
  },
  {
    id: 'codeswitch',
    label: '代码混合',
    prompt: '用中英混合解释什么是 attention mechanism，以及它对 Transformer 的重要性。',
  },
];

async function phaseCapability(client, log) {
  log('========== ③ 能力探针 ==========');
  log('只看「异常输出」，不看对错。请求失败会单列，不计入异常信号。\n');
  const results = [];
  for (const p of PROBES) {
    const r = await client.call(p.prompt, 900);
    const n = r.verdict.ok ? P.normalize(r.json) : null;
    const content = n && typeof n.text === 'string' ? n.text : null;
    results.push({
      id: p.id,
      label: p.label,
      ok: r.verdict.ok,
      failureReason: r.verdict.ok ? null : r.verdict.reason,
      failureDetail: r.verdict.ok ? null : r.verdict.detail,
      status: r.res.status,
      elapsedMs: r.elapsedMs,
      contentChars: content === null ? null : content.length,
      reasoningChars: n ? (n.reasoningLength ?? null) : null,
      emptyContent: Boolean(r.verdict.ok && content !== null && content.trim() === ''),
      usage: n ? n.usage : null,
      text: content,
    });
    const tag = r.verdict.ok
      ? `content=${content === null ? 'n/a' : content.length} reasoning=${n.reasoningLength ?? 'n/a'}${content !== null && content.trim() === '' ? '  [空content]' : ''}`
      : `[${r.verdict.reason}] ${r.verdict.detail.slice(0, 80)}`;
    log(`  [${p.label}] ${r.elapsedMs}ms ${tag}`);
  }
  log('');
  return results;
}

/** 并发受限地跑 N 次短请求，采集后端指纹。 */
async function phaseFingerprint(client, args, log) {
  log(`========== ④ 后端指纹分析（${args.n} 次采样，并发 ${args.concurrency}）==========\n`);
  const samples = new Array(args.n);
  let cursor = 0;

  async function worker() {
    for (;;) {
      const idx = cursor++;
      if (idx >= args.n) return;
      const r = await client.call('1+1=?', 64);
      const n = r.verdict.ok ? P.normalize(r.json) : null;
      const h = r.res.headers || {};
      samples[idx] = {
        index: idx,
        ok: r.verdict.ok,
        failureReason: r.verdict.ok ? null : r.verdict.reason,
        status: r.res.status,
        elapsedMs: r.elapsedMs,
        id: n ? n.id : undefined,
        idKind: n ? P.idKind(n.id) : 'none',
        usageSignature: n ? P.usageSignature(r.json) : null,
        model: n ? n.model : undefined,
        responseHeaders: {
          via: h.via,
          server: h.server,
          requestIdPrefix: h['x-request-id'] ? String(h['x-request-id']).slice(0, 12) : undefined,
        },
      };
    }
  }

  await Promise.all(Array.from({ length: Math.min(args.concurrency, args.n) }, worker));

  const okSamples = samples.filter((s) => s && s.ok);
  const failed = samples.filter((s) => s && !s.ok);

  // 关键修正：混池判据是 (id 格式, usage 结构) 组合的多样性，
  // 不是只看 id 格式 —— 同一 id 格式下 usage 结构互斥，同样是不同实现。
  const combos = new Map();
  for (const s of okSamples) {
    const key = `${s.idKind} || ${s.usageSignature}`;
    if (!combos.has(key)) {
      combos.set(key, { key, idKind: s.idKind, usageSignature: s.usageSignature, count: 0, latencies: [] });
    }
    const c = combos.get(key);
    c.count++;
    c.latencies.push(s.elapsedMs);
  }
  const groups = [...combos.values()].map((c) => ({
    key: c.key,
    idKind: c.idKind,
    usageSignature: c.usageSignature,
    count: c.count,
    latencyMin: Math.min(...c.latencies),
    latencyMax: Math.max(...c.latencies),
  }));

  const distinctIdKinds = new Set(okSamples.map((s) => s.idKind)).size;
  const distinctCombos = groups.length;

  for (const g of groups) {
    log(`  ${String(g.count).padStart(2)}x [${g.idKind}] ${g.usageSignature}  延迟 ${g.latencyMin}~${g.latencyMax}ms`);
  }
  log('');
  log(`  有效样本 ${okSamples.length}/${args.n}，失败 ${failed.length}`);
  if (failed.length) {
    const byReason = {};
    for (const f of failed) byReason[f.failureReason] = (byReason[f.failureReason] || 0) + 1;
    log('  失败原因: ' + Object.entries(byReason).map(([k, v]) => `${k}x${v}`).join(', '));
    log('  注意: 失败请求不计入指纹统计，也不构成能力异常证据');
  }
  log(`  id 格式 ${distinctIdKinds} 种，指纹组合 ${distinctCombos} 种`);
  if (distinctCombos > 1) {
    log('  [混池信号] 同一模型返回多种互斥指纹 = 疑似多个不同实现');
  } else if (okSamples.length > 0) {
    log('  单一指纹 = 本次采样未见混池（低占比混池需更大样本才能检出）');
  }
  log('');

  return {
    samples,
    groups,
    okCount: okSamples.length,
    failedCount: failed.length,
    distinctIdKinds,
    distinctCombos,
    failed,
  };
}

// ---------------------------------------------------------------- 产物

function renderMarkdown(report) {
  const L = [];
  const t = report.target;
  L.push(`# 模型真伪取证报告：\`${t.model}\``);
  L.push('');
  L.push(`- baseURL: \`${t.base}\``);
  L.push(`- 协议: \`${t.protocol}\``);
  L.push(`- 采样: 指纹 ${t.n} 次，单请求超时 ${t.timeoutMs}ms`);
  L.push(`- 生成时间: ${report.generatedAt}`);
  L.push(`- 探针版本: ${report.version}`);
  L.push('');
  L.push('> 本报告只陈列证据，不定级。定级请对照 `references/evidence-scoring.md`。');
  L.push('');

  L.push('## ① 命名静态检查');
  L.push('');
  if (!report.naming.issues.length) {
    L.push('未发现命名异常。');
  } else {
    L.push('| 类型 | 描述 | 备注 |');
    L.push('|---|---|---|');
    for (const i of report.naming.issues) L.push(`| ${i.kind} | ${i.message} | ${i.note || ''} |`);
  }
  L.push('');

  if (report.identity) {
    L.push('## ② 身份自证');
    L.push('');
    for (const step of report.identity) {
      L.push(`### ${step.label}`);
      L.push('');
      L.push(`- 请求: ${step.ok ? '成功' : `失败（${step.failureReason}：${step.failureDetail}）`}`);
      L.push(`- 耗时: ${step.elapsedMs}ms`);
      L.push('');
      L.push(step.text ? '```text\n' + step.text.slice(0, 2000) + '\n```' : '_无正文_');
      L.push('');
    }
  }

  if (report.capability) {
    L.push('## ③ 能力探针');
    L.push('');
    L.push('| 题目 | 结果 | 耗时 | 正文 | 推理 | 异常 |');
    L.push('|---|---|---|---|---|---|');
    for (const c of report.capability) {
      const status = c.ok ? '成功' : `失败 ${c.failureReason}`;
      const flags = [];
      if (c.emptyContent) flags.push('空 content');
      if (c.failureReason === 'timeout') flags.push('超时');
      L.push(`| ${c.label} | ${status} | ${c.elapsedMs}ms | ${c.contentChars ?? '-'} | ${c.reasoningChars ?? '-'} | ${flags.join('、') || '-'} |`);
    }
    L.push('');
  }

  const fp = report.fingerprint;
  if (fp) {
    L.push('## ④ 后端指纹');
    L.push('');
    L.push(`有效样本 ${fp.okCount}/${t.n}，失败 ${fp.failedCount}；id 格式 ${fp.distinctIdKinds} 种，指纹组合 ${fp.distinctCombos} 种。`);
    L.push('');
    L.push('| 次数 | id 格式 | usage 结构 | 延迟区间 |');
    L.push('|---|---|---|---|');
    for (const g of fp.groups) {
      L.push(`| ${g.count} | ${g.idKind} | \`${g.usageSignature}\` | ${g.latencyMin}~${g.latencyMax}ms |`);
    }
    L.push('');
    if (fp.failed.length) {
      L.push('失败请求：');
      L.push('');
      L.push('| # | 原因 | 状态 |');
      L.push('|---|---|---|');
      for (const f of fp.failed) L.push(`| ${f.index} | ${f.failureReason} | ${f.status} |`);
      L.push('');
    }
  }

  L.push('## 待人工判断');
  L.push('');
  L.push('- [ ] 一档证据（实锤）：');
  L.push('- [ ] 二档证据（强信号）：');
  L.push('- [ ] 三档证据（弱信号）：');
  L.push('- [ ] 未验证项：');
  L.push('- [ ] 结论：真 / 疑 / 假');
  L.push('');
  return L.join('\n');
}

// ---------------------------------------------------------------- 主流程

async function main() {
  let args;
  try {
    args = parseArgs(process.argv);
  } catch (e) {
    process.stderr.write('参数错误: ' + e.message + '\n\n' + USAGE);
    process.exit(2);
    return;
  }

  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!args.base || !args.model) {
    process.stderr.write('缺少必填参数 --base / --model\n\n' + USAGE);
    process.exit(2);
    return;
  }
  if (!args.key) {
    process.stderr.write(
      '没有取到 API Key。\n' +
      '请用 --key-env <变量名> 指定存放 Key 的环境变量，或在环境里设置 MODEL_CHECK_KEY。\n' +
      '（不建议用 --key 直接传值：它会出现在 shell 历史与进程列表中。）\n',
    );
    process.exit(2);
    return;
  }

  const log = args.quiet ? () => {} : (line) => process.stdout.write(line + '\n');
  const client = makeClient(args);

  log('========================================');
  log(`模型真伪取证：${args.model}`);
  log(`地址：${H.redactUrl(client.endpoint)}`);
  log(`协议：${args.protocol}`);
  log('========================================\n');

  const report = {
    version: VERSION,
    generatedAt: new Date().toISOString(),
    target: {
      model: args.model,
      base: H.redactUrl(client.endpoint),
      protocol: args.protocol,
      n: args.n,
      timeoutMs: args.timeoutMs,
      maxTokensParam: args.maxTokensParam,
    },
    naming: checkNaming(args.model),
  };

  log('========== ① 命名静态检查 ==========');
  if (!report.naming.issues.length) log('未发现明显命名异常');
  else for (const i of report.naming.issues) log('  [!] ' + i.message + (i.note ? `（${i.note}）` : ''));
  log('');

  const skip = new Set(args.skip);
  try {
    if (!skip.has('identity')) report.identity = await phaseIdentity(client, log);
    if (!skip.has('capability')) report.capability = await phaseCapability(client, log);
    if (!skip.has('fingerprint')) report.fingerprint = await phaseFingerprint(client, args, log);
  } catch (e) {
    process.stderr.write('取证中断: ' + (e && e.stack ? e.stack : e) + '\n');
    process.exitCode = 1;
  }

  // 产物落盘：结论可复核的前提，也是 v0.1 最大的可复现性缺口
  const outBase = args.out || path.join(process.cwd(), `model-check-${args.model.replace(/[^\w.-]+/g, '_')}`);
  const jsonPath = outBase + '.json';
  const mdPath = outBase + '.md';
  fs.mkdirSync(path.dirname(path.resolve(jsonPath)), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  if (!args.jsonOnly) fs.writeFileSync(mdPath, renderMarkdown(report), 'utf8');

  if (args.quiet) {
    const fp = report.fingerprint;
    process.stdout.write(JSON.stringify({
      model: args.model,
      base: report.target.base,
      namingIssues: report.naming.issues.length,
      capabilityFailed: report.capability ? report.capability.filter((c) => !c.ok).length : null,
      emptyContent: report.capability ? report.capability.filter((c) => c.emptyContent).length : null,
      fingerprintCombos: fp ? fp.distinctCombos : null,
      fingerprintFailed: fp ? fp.failedCount : null,
    }) + '\n');
  }

  process.stdout.write(`\n产物：\n  ${jsonPath}${args.jsonOnly ? '' : '\n  ' + mdPath}\n`);
  process.stdout.write('\n下一步：按 references/evidence-scoring.md 的证据档位与定级规则得出结论。\n');
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write('未捕获异常: ' + (e && e.stack ? e.stack : e) + '\n');
    process.exit(1);
  });
}

module.exports = { main, PROBES };
