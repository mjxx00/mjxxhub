# 已知供应商指纹与探针题库

本文档沉淀「模型真伪取证」中可复用的经验数据：第 5 步的指纹特征表，和第 4 步的探针题库。

> 供应商名只作**举例**，不代表已确认的上游。API 字段能区分「不同实现」，不能确定具体公司——要确定必须对比官方渠道输出。详见 `evidence-scoring.md` 的诚实边界。

## 后端指纹特征表

同一个模型 id，若连续请求返回多种互斥的指纹，说明网关背后是多个不同实现（混池）。下表按「决定性字段」区分。

### id 格式

| id 格式 | 样例 | 常见来源（举例，非确认） |
|---------|------|---------|
| `chatcmpl-hex` | `chatcmpl-6b151fab365798b42886df06` | 实现 A |
| `chatcmpl-时间戳-uuid` | `chatcmpl-20260606164116-78a0dff9-f175-49ee-...` | 实现 B |
| `32位及以上 hex` | `0217965464905688ec4850270d15c01a...` | 实现 C |
| `gw-<hex>` | `gw-4c49267001a24aaa9012148e50` | 实现 D（网关层） |
| `msg_*` | `msg_01XFDUDYJgAACzvnptvVoYEL` | Anthropic 协议原生 |
| `resp_*` | `resp_68a1b2c3d4e5` | OpenAI Responses 原生 |
| `gen-*` | `gen-1734567890-AbCdEf` | 某些网关/路由层 |

前四行来自中转站实测；后三行是协议原生的 id 前缀。若一个声称是 A 厂商的模型返回了 `msg_` 前缀，说明它至少经由 Anthropic 协议转发——这本身不是造假，但要记录。

`scripts/lib/parse.cjs` 的 `idKind()` 必须与上表保持同步，加新格式时两边一起改。

### usage 键结构（强区分度）

`completion_tokens_details` 里的键，各家不同：

| 特征 | 键结构 | 判定 |
|------|--------|------|
| 仅 reasoning_tokens | `completion_tokens_details: {reasoning_tokens}` | 最简实现 |
| 含 MTP 计费字段 | `{reasoning_tokens, accepted_prediction_tokens, rejected_prediction_tokens}` | 带投机解码计费的实现 |
| 含音频/文本拆分 | 上者 + `audio_tokens, text_tokens` | 多模态 + MTP |

`prompt_tokens_details` 同理：

- 仅 `cached_tokens` → 简单实现
- 含 `cache_write_tokens + image_tokens + audio_tokens + text_tokens` → 多模态全功能实现

### 顶层字段特征

| 字段 | 含义 | 指纹价值 |
|------|------|---------|
| `service_tier: "default"` | 服务层级标记 | 特定服务栈的标志 |
| `metadata.weight_version` | 权重灰度版本 | 带灰度发布机制的供应商才有，罕见 |
| `matched_stop` | 停止符匹配信息 | 某些实现独有 |
| `tool_calls: null`（显式） | 显式输出 null | 与「省略 tool_calls 字段」是不同实现 |

### 响应头

- `server: volc-dcdn` + `x-dsa-trace-id` + `x-tt-trace-tag` → 某云厂商的动态 CDN
- `via: n129-227-080-xxx.bdcdn-sgedge01.ToB` → 某云 CDN 新加坡边缘（`ToB` 面向企业）
- `x-request-ip`、`x-dsa-origin-status` → 网关透传上游状态

响应头最容易被中间层改写，**只能当弱信号**。

### 配额头（判断是否多账号轮询）

`x-ratelimit-remaining-requests` / `x-ratelimit-remaining-tokens`：

- **恒定不递减** → 静态伪造值，或按 API Key 而非上游账号计算
- **多个独立递减序列** → 多账号轮询
- 不能仅凭配额头判断轮询，要结合 id 格式是否一致

## 采样量与检出概率

混池信号是概率性的：占比 p 的混池，采 N 次至少抽到一次的期望概率是 `1-(1-p)^N`。

| 混池占比 | N=10 | N=20 | N=50 |
|---|---|---|---|
| 50% | 99.9% | ≈100% | ≈100% |
| 20% | 89% | 99% | ≈100% |
| 15% | 80% | 96% | ≈100% |
| 10% | 65% | 88% | 99.5% |
| 5% | 40% | 64% | 92% |
| 1% | 10% | 18% | 39% |

所以：**「没看到混池指纹」不等于「不存在混池」**。N=20 能可靠检出 ≥15% 的混池；若要排查 5% 的低占比混池，应把 `--n` 提到 50 以上。写结论时必须说清采样量。

## 能力探针题库（第 4 步）

脚本已内置这 8 题。此处留档是为了让读者能按需替换成自己的题库。

| 题 | 考什么 | 为什么选它 |
|---|---|---|
| 逻辑推理 | 三真话/假话/随机者谜题 | 需要多步假设检验，小模型常给出自信的错误答案 |
| 竞赛数学 | `1^3+...+100^3 mod 7` | 有唯一确定的答案，便于区分「算错」与「糊弄」 |
| 反事实推理 | 冰比水重会怎样 | 训练数据里没有直接答案，考的是世界模型而非检索 |
| 算法 | O(n) 找第 k 大，不许排序 | 有标准解（quickselect），错解暴露推理断裂 |
| 找 bug | 归并排序稳定性 | 代码里没有语法错误，只有语义缺陷，考真实理解 |
| 长文本检索 | needle-in-haystack | 考上下文窗口是否真的有效，而非标称值 |
| 多语言 | 中英翻译 + 文化内涵 | 低质量模型在成语层面明显退化 |
| 代码混合 | 中英混合解释 attention | 中英混排是中文用户的高频场景，也是降级模型的薄弱点 |

判读要点见 SKILL.md 第 4 步，此处不重复。

## 维护

- 新增指纹特征：同时更新本表与 `scripts/lib/parse.cjs` 的 `idKind` / `usageSignature`，两边不一致会导致脚本判读与文档规则脱节
- 新增命名规则：改 `scripts/lib/naming-signals.json`，不要改代码
- 每次更新在表头标注日期，避免读者误以为清单永远有效
