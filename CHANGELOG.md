# 变更记录

## 0.2.0 — 2026-12-09

面向公开仓库的重写。修掉三个会导致**错误结论**的缺陷，并补齐可复现验证。

### 修复：会造出假证据的三个 bug

- **带端口的 baseURL 必然失败。** 原实现把 `url.host`（含 `:端口`）当主机名传给 `https.request`，`https://127.0.0.1:8931/v1` 直接 `ENOTFOUND`。失败又被下游记成「空 content」，凭空生成「能力异常」证据。现改为 `hostname` + `port` 分离，并按 `url.protocol` 选择 `http`/`https`。
- **Responses 协议解析不出正文。** 原实现只认 `output_text`，而真实 Responses 响应把正文放在 `output[].content[].text`，推理放在 `output[].type === "reasoning"`。结果每个 Responses 模型都被判「大量空 content」——恰好是该工具定义的关键异常信号。现按响应形状自动识别三种协议。
- **HTTP 错误被当成模型作答。** 原实现见 `error` 字段就返回 `error.message`，`401 {message:"Incorrect API key provided"}` 会被当作模型正文，同时污染指纹采样与能力统计。现按状态码分类，失败请求单列且排除出统计。

### 修复：会导致漏判或误报的问题

- **混池判据过窄。** 原来只看 `id` 格式种类数；同一 id 格式下 `usage` 结构互斥（真实混池常见形态）永远不报警。现按 `(id 格式, usage 结构)` 组合判定。
- **日期后缀误报。** 原来把 `-\d{8}$` 一律当「第三方命名痕迹」，但 `claude-3-5-sonnet-20241022` 这类官方 id 本来就带日期。现降为弱信号并注明原因。
- **带前缀的 id 漏判。** 命名正则用 `^` 锚定，`anthropic/claude-opus-5` 这类漏判。现取消锚定。
- **anthropic 路径拼错。** base 写成 `.../v1` 时会拼出 `/v1/v1/messages`。现判断路径中是否已有版本段。
- **`max_tokens` 硬编码。** 只认 `max_completion_tokens` 的服务端会直接 400。现可用 `--max-tokens-param` 切换。

### 新增

- `scripts/lib/` 拆分为 `http` / `parse` / `naming` 三个模块，可独立测试
- `scripts/selftest.cjs`：24 项离线断言，不需要 Key，不需要外网
- `scripts/mock-server.cjs`：本地假网关，覆盖三种协议、三种 id 格式、401/429/非 JSON
- `scripts/lib/naming-signals.json`：命名规则外置为唯一真源，不再散落在代码与文档
- `--out` 产物落盘：输出 JSON（完整证据）+ Markdown（人读报告，含待填定级清单）
- `--concurrency` / `--retries` / `--timeout` / `--skip` / `--quiet`
- 采样量与检出概率换算表（`references/fingerprints.md`）
- `evals/evals.json`：3 条行为评测，其中 2 条不需要真实 Key

### 内容重构

- 删除 `references/fingerprints.md` 中与 SKILL.md 逐字重复的身份自证探针、能力异常信号、命名启发式三节
- 删除 SKILL.md 中「运行脚本前先用 read 读一遍 probe.cjs」——参数已列全，这句只会逼模型白读 340 行脚本
- 「知识截止与版本号时代不符」由一档降为二档，理由见 `references/evidence-scoring.md`
- 指纹表中的厂商实名归因改为匿名实现标签，与「无法 100% 锁定上游」的诚实边界统一
- 新增「输出结论」章节，给出固定结构，不再每次自创格式

### 破坏性变更

- `probe.cjs` 从技能根目录移到 `scripts/`，参数名有变：新增 `--key-env`，推荐用它代替 `--key`
- 技能根目录改为仓库根（原来在 `data/.dsh/skills/model-check/`）
- `--key` 仍可用但不再推荐，脚本会在缺 Key 时提示改用 `--key-env`

---

## 0.1.0 — 初版

四段取证流程（命名 / 身份自证 / 能力探针 / 后端指纹）+ 定级标准 + 诚实边界。
