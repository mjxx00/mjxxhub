# Security Policy / 安全策略

[English](#english) | [简体中文](#简体中文)

---

## English

### Scope

`model-check` calls third-party model APIs using credentials *you* provide. The security-relevant surface is small but not empty, so this document states exactly what the tool does with your data.

### How credentials are handled

- **The tool never stores, transmits, or logs your API key to any third party.** The key is used solely to set the `Authorization` (or `x-api-key`) header on requests to the `--base` endpoint you specify.
- **Keys are read from environment variables.** Use `--key-env <NAME>`, or set `MODEL_CHECK_KEY`. The `--key <value>` form exists but is discouraged: command-line arguments are visible in shell history and in the process list of other users on the same machine.
- **URLs are redacted before being written to reports.** `redactUrl()` strips the query string and userinfo, so a `--base` value like `https://api.example.ai/v1?token=secret` is recorded as `https://api.example.ai/v1`.
- **No telemetry.** The tool makes no network requests other than the ones to your specified `--base` endpoint. There is no analytics, no update check, and no phone-home.

### What the output files can contain

Reports (`model-check-<id>.json` and `.md`) are evidence records. They can include:

- the `--base` URL (redacted, but the host and path remain)
- raw model responses, including anything the model chose to output
- request IDs, response header excerpts, and usage counters
- the model id under test

**Do not commit report files to a public repository, and review them before sharing.** Request IDs and response headers can be sufficient to identify your account or upstream provider to someone who already has partial information. `.gitignore` in this repository excludes `model-check-*.json` and `model-check-*.md` by default.

### Responsible testing

Only run this tool against endpoints and credentials you are authorized to use. Probing a service you do not own, or one whose terms prohibit automated testing, is out of scope for this project and is your responsibility, not the maintainer's.

Note that the tool intentionally sends unusual or adversarial-looking prompts (contradiction traps, adversarial reasoning problems) to the target model. Make sure this is acceptable under the terms of the service you are testing.

### Dependencies

The tool has **zero third-party runtime dependencies** — only Node.js built-in modules (`assert`, `fs`, `http`, `https`, `path`, `os`). The self-test runs entirely offline against a local mock server. This keeps the supply-chain surface at zero.

### Supported versions

The latest commit on `main` is the only supported version. Fixes are applied there.

### Reporting a vulnerability

If you find a security issue — for example, a way to make the tool leak a credential, write a key into a report file, or execute unintended code — please report it privately rather than opening a public issue:

**Open a [private security advisory](https://github.com/mjxx00/model-check/security/advisories/new)** on this repository.

Please include what you did, what happened, and what you expected. A minimal reproduction helps. Since this is a small project, no formal SLA is offered, but genuine reports will be acknowledged.

---

## 简体中文

### 适用范围

`model-check` 使用**你提供的**凭证调用第三方模型 API。涉及安全的表面积不大，但并非为零，因此本文档明确说明这个工具如何处理你的数据。

### 凭证如何处理

- **工具不会把你的 API Key 存储、外传或记录到任何第三方。** Key 只用于给你指定的 `--base` 地址设置 `Authorization`（或 `x-api-key`）请求头。
- **Key 从环境变量读取。** 请用 `--key-env <变量名>`，或设置 `MODEL_CHECK_KEY`。`--key <值>` 这种形式虽然可用但不推荐：命令行参数会留在 shell 历史里，也能被同机器上的其他用户从进程列表中看到。
- **URL 在写入报告前会被脱敏。** `redactUrl()` 会去掉 query 与 userinfo，因此 `--base https://api.example.ai/v1?token=secret` 只会被记成 `https://api.example.ai/v1`。
- **没有遥测。** 除了发往你指定的 `--base` 的请求之外，工具不产生任何其他网络请求。没有统计上报，没有版本检查，也没有回连。

### 产物文件里可能有什么

报告（`model-check-<id>.json` 与 `.md`）是证据记录，可能包含：

- `--base` 地址（已脱敏，但主机名与路径仍在）
- 模型的原始回答，包括它输出的任何内容
- 请求 id、响应头片段、token 用量计数
- 被测模型的 id

**不要把报告文件提交到公开仓库，分享前请先检查。** 请求 id 和响应头，对已经掌握部分信息的人来说，可能足以定位你的账号或上游供应商。本仓库的 `.gitignore` 已默认排除 `model-check-*.json` 与 `model-check-*.md`。

### 授权与合规

请只对你**有权使用**的地址和凭证运行本工具。探测不属于你的服务，或探测服务条款禁止自动化测试的对象，不属于本项目范围，责任在你自己。

另外请注意，工具会**刻意**向目标模型发送看似挑衅或异常的问题（自相矛盾陷阱、对抗性推理题）。请确认你所测服务的条款允许这类操作。

### 依赖

本工具**没有第三方运行时依赖**，只用 Node.js 内置模块（`assert`、`fs`、`http`、`https`、`path`、`os`）。自测完全离线，跑在本地假网关上。因此供应链攻击面为零。

### 支持的版本

只有 `main` 分支的最新提交受支持，修复也只应用在那里。

### 报告安全问题

如果你发现了安全问题——例如能让工具泄露凭证、把 Key 写进报告文件，或执行非预期代码——请**私下**报告，不要开公开 issue：

在本仓库开一个 [**私密安全通告**](https://github.com/mjxx00/model-check/security/advisories/new)。

请说明你做了什么、发生了什么、你预期是什么。能给出最小复现最好。这是个小项目，没有正式的响应时限承诺，但真实有效的报告一定会被处理。
