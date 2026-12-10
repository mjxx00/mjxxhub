[English](README.md) | 简体中文

# model-check

[![selftest](https://github.com/mjxx00/model-check/actions/workflows/selftest.yml/badge.svg)](https://github.com/mjxx00/model-check/actions/workflows/selftest.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![dependencies: none](https://img.shields.io/badge/dependencies-none-brightgreen.svg)](#自测不需要-key不需要外网)

判断一个 AI 模型是否「名实相符」的取证工具。

面向的场景：你从中转站、API 聚合站或某个不明来源拿到一个模型 id，它自称是 `gpt-6`、`claude-opus-5`、`deepseek-v4-pro`。你想知道——**这到底是官方模型，还是被改名、降级、混池冒充的旧模型？**

这个工具不猜，它采集证据。

- 版本号可以编造，但 API 响应里的**后端指纹**和模型的**能力边界**很难伪装
- 输出是**可复核的证据清单**（JSON + Markdown），不是一句「我觉得它是假的」

## 它做什么

四段取证，全部落盘：

| 阶段 | 内容 | 产出 |
|---|---|---|
| ① 命名检查 | 超前版本号、非规范拼写、日期后缀 | 疑点清单（不是结论） |
| ② 身份自证 | 两个交叉问题，逼模型自相矛盾 | 原始回答 |
| ③ 能力探针 | 8 道题（逻辑/数学/算法/长文本/多语言…） | 每题耗时、正文长度、推理长度、异常标记 |
| ④ 后端指纹 | N 次采样，按 (id 格式 + usage 结构) 分组 | 指纹组合、延迟分布、失败清单 |

然后由你（或调用它的 agent）对照 [`references/evidence-scoring.md`](references/evidence-scoring.md) 的档位标准给出「真 / 疑 / 假」。

## 快速开始

需要 Node.js 18+。**无第三方依赖。**

```bash
# 1. 把 Key 放进环境变量（不要写在命令行里）
export MODEL_CHECK_KEY='sk-...'        # macOS / Linux
$env:MODEL_CHECK_KEY='sk-...'          # PowerShell

# 2. 取证
node scripts/probe.cjs \
  --base https://api.example.ai/v1 \
  --key-env MODEL_CHECK_KEY \
  --model deepseek-v4-pro \
  --protocol completions \
  --n 20

# 3. 产物
#    model-check-deepseek-v4-pro.json   完整证据，机器可读
#    model-check-deepseek-v4-pro.md     人读报告 + 待填的定级清单
```

Windows 上如果用 PowerShell，建议显式设置 UTF-8：

```powershell
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
```

## 常用参数

| 参数 | 说明 | 默认 |
|---|---|---|
| `--base` | 服务地址。没有 `/v1` 会自动补 | 必填 |
| `--model` | 目标模型 id | 必填 |
| `--key-env` | Key 所在的环境变量名（**推荐**） | — |
| `--key` | 直接给 Key（不推荐，会进 shell 历史与进程列表） | — |
| `--protocol` | `completions` / `responses` / `anthropic` | `completions` |
| `--n` | 指纹采样次数 | 20 |
| `--timeout` | 单请求超时（ms） | 120000 |
| `--concurrency` | 指纹采样并发 | 2 |
| `--retries` | 429 / 5xx / 超时的重试次数 | 1 |
| `--max-tokens-param` | `max_tokens` / `max_completion_tokens` | `max_tokens` |
| `--skip` | 跳过阶段：`identity,capability,fingerprint` | — |
| `--out` | 产物前缀 | `./model-check-<id>` |
| `--json-only` | 只写 JSON | — |
| `--quiet` | 只在最后输出一行 JSON 摘要 | — |

也可以用环境变量：`MODEL_CHECK_BASE`、`MODEL_CHECK_MODEL`、`MODEL_CHECK_KEY`。

### 选哪个 protocol

| 你的服务 | protocol |
|---|---|
| 标准 OpenAI 兼容（`/chat/completions`） | `completions` |
| OpenAI 新版 Responses API（`/responses`） | `responses` |
| Anthropic 兼容（`/messages`） | `anthropic` |

选错会 404。如果服务同时提供多种，优先测 `completions`——兼容实现最多，指纹特征也最丰富。

## 自测（不需要 Key，不需要外网）

```bash
node scripts/selftest.cjs
```

34 项断言，会启动一个本地假网关，覆盖三类最容易静默出错的情况：

1. **带端口的地址**能连通（`127.0.0.1:8931` 这类）
2. **Responses 协议**能解析出正文与推理长度
3. **401 / 429 / 非 JSON** 不会被当成「模型作答」

假网关也可以单独跑，用来手工试：

```bash
node scripts/mock-server.cjs --port 8787
# 另开一个终端：
MODEL_CHECK_KEY=x node scripts/probe.cjs --base http://127.0.0.1:8787/v1 --key-env MODEL_CHECK_KEY --model mock-model --n 6
```

同一套测试会在 CI 上跑 Node 18、20、24 三个版本，见 [`.github/workflows/selftest.yml`](.github/workflows/selftest.yml)。因为它不需要 Key、不需要外网，所以 CI 里没有任何需要配置的东西，也没有可泄露的东西。

它同时会校验 `SKILL.md` 的 frontmatter。这个检查是有具体原因的：frontmatter 一旦写坏，技能会**静默消失**——模型看不到它，也不会有任何报错。校验器会拒绝：缺失 frontmatter、name 非 kebab-case、description 缺失或超长、description 含尖括号、带 UTF-8 BOM、`references/` 链接悬空、以及嵌套的 `SKILL.md`。

## 凭证与安全

工具不会把你的 Key 存储或发送到 `--base` 之外的任何地方，并且会在写报告前抹掉 URL 里的 query。但报告文件仍可能包含你的 baseURL、请求 id 和模型的原始输出——**分享前请检查，不要提交到公开仓库**（仓库自带的 `.gitignore` 已默认排除）。详见 [SECURITY.md](SECURITY.md)。

## 作为 agent 技能使用

本仓库根目录就是技能本体（`SKILL.md` + `references/` + `scripts/`）。装进任何遵循 `SKILL.md` 约定的项目技能目录即可，例如 DeepSeek Harness 的 `.dsh/skills/`：

```bash
git clone https://github.com/mjxx00/model-check.git .dsh/skills/model-check
```

或者拷到你自己的 `~/.dsh/skills/model-check`（用户级，全局可用）。

装好之后，跟 agent 说「帮我查一下这个站给的 `deepseek-v4-pro` 是不是真的」，它会加载本技能并按流程取证。

> 技能目录要求：`<root>/<name>/SKILL.md`，只扫描一层。嵌套的 `**/SKILL.md` 不会被发现。

## 设计原则

**1. 失败不是证据。**
`401`、`429`、超时、非 JSON 都归类为「请求失败」，单独列出，**不进入**能力与指纹统计。把「钥匙不对」当成「模型很笨」是这类工具最常见的翻车方式。

**2. 命名只是疑点。**
网关自有命名（`deepseek-v4`）能调用，不代表是官方版本；但也不代表是假的。「我不知道有没有这个版本」永远不等于「它不存在」。

**3. 采样量决定结论强度。**
20 次采样只能可靠检出占比 >15% 的混池。报告里会写明采样量，结论里也必须说清「本次未发现」不等于「不存在」。

**4. 结论必须可复核。**
所有原始响应落盘到 JSON，报告里的每条证据都指向具体字段。不允许「我觉得像」。

## 局限

- **只支持 HTTP API 模型**。Gemini 原生 `generateContent` 需先映射到 OpenAI 兼容层
- **不能确定上游具体是哪家公司**。API 字段只能区分「不同实现」。要确定必须对比官方渠道直连输出
- **身份自证依赖模型的诚实度**。有些模型被训练成一律答「我是 AI 助手」，这会让第 3 步失效——此时只能靠第 4、5 步
- **命名清单会过期**。`scripts/lib/naming-signals.json` 里的「未发布版本」列表需要人工维护

## 目录

```
.
├── SKILL.md                     技能主文档（agent 加载的正文）
├── README.md                    英文说明
├── README.zh-CN.md              中文说明（本文件）
├── SECURITY.md                  凭证处理与漏洞报告
├── references/
│   ├── evidence-scoring.md      证据档位、定级规则、诚实边界
│   └── fingerprints.md          指纹特征表、检出概率、探针题库
├── scripts/
│   ├── probe.cjs                取证主程序
│   ├── selftest.cjs             离线自测
│   ├── lint-skill.cjs           SKILL.md frontmatter 校验
│   ├── mock-server.cjs          本地假网关
│   └── lib/
│       ├── http.cjs             请求层（地址拼装、错误分类、重试）
│       ├── parse.cjs            响应解析（三种协议的形状归一）
│       ├── naming.cjs           命名检查
│       └── naming-signals.json  命名规则（唯一真源）
├── evals/evals.json             触发与行为评测用例
└── .github/workflows/           CI：在 Node 18 / 20 / 24 上跑自测
```

## 许可

MIT，见 [LICENSE](LICENSE)。
