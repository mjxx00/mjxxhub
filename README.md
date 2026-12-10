English | [简体中文](README.zh-CN.md)

# model-check

[![selftest](https://github.com/mjxx00/model-check/actions/workflows/selftest.yml/badge.svg)](https://github.com/mjxx00/model-check/actions/workflows/selftest.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![dependencies: none](https://img.shields.io/badge/dependencies-none-brightgreen.svg)](#self-test-no-key-no-internet-required)

A forensics tool for finding out whether an AI model is really what it claims to be.

The scenario: you get a model id from a relay, an API aggregator, or some unknown provider. It calls itself `gpt-6`, `claude-opus-5`, or `deepseek-v4-pro`. You want to know — **is this the official model, or an older model that has been renamed, downgraded, or mixed into a pool?**

This tool doesn't guess. It collects evidence.

- Version numbers can be invented, but the **backend fingerprints** in API responses and the model's **capability boundaries** are hard to fake
- The output is a **reviewable evidence record** (JSON + Markdown), not a one-line "I think it's fake"

## What it does

Four phases, all written to disk:

| Phase | What runs | Output |
|---|---|---|
| ① Naming check | Overreaching version numbers, non-standard spelling, date suffixes | A list of suspicions (not a verdict) |
| ② Self-identification | Two cross-checking questions that push the model into contradicting itself | Raw answers |
| ③ Capability probes | 8 problems (logic / math / algorithms / long context / multilingual…) | Latency, content length, reasoning length, anomaly flags per problem |
| ④ Backend fingerprint | N samples, grouped by (id format + usage shape) | Fingerprint groups, latency spread, failure list |

Then you — or the agent calling this — compare the results against the tier rules in [`references/evidence-scoring.md`](references/evidence-scoring.md) and conclude **real / doubtful / fake**.

## Quick start

Requires Node.js 18+. **No third-party dependencies.**

```bash
# 1. Put the key in an environment variable (not on the command line)
export MODEL_CHECK_KEY='sk-...'        # macOS / Linux

# 2. Run the probe
node scripts/probe.cjs \
  --base https://api.example.ai/v1 \
  --key-env MODEL_CHECK_KEY \
  --model deepseek-v4-pro \
  --protocol completions \
  --n 20

# 3. Output
#    model-check-deepseek-v4-pro.json   full evidence, machine-readable
#    model-check-deepseek-v4-pro.md     human-readable report + verdict checklist
```

On Windows PowerShell:

```powershell
$env:MODEL_CHECK_KEY='sk-...'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
```

## Options

| Option | Description | Default |
|---|---|---|
| `--base` | Service URL. `/v1` is appended automatically if missing | required |
| `--model` | Target model id | required |
| `--key-env` | Name of the environment variable holding the key (**recommended**) | — |
| `--key` | Pass the key directly (not recommended: it lands in shell history and process lists) | — |
| `--protocol` | `completions` / `responses` / `anthropic` | `completions` |
| `--n` | Number of fingerprint samples | 20 |
| `--timeout` | Per-request timeout (ms) | 120000 |
| `--concurrency` | Fingerprint sampling concurrency | 2 |
| `--retries` | Retries for 429 / 5xx / timeout | 1 |
| `--max-tokens-param` | `max_tokens` / `max_completion_tokens` | `max_tokens` |
| `--skip` | Skip phases: `identity,capability,fingerprint` | — |
| `--out` | Output path prefix | `./model-check-<id>` |
| `--json-only` | Write JSON only | — |
| `--quiet` | Print a single JSON summary line at the end | — |

Environment variables also work: `MODEL_CHECK_BASE`, `MODEL_CHECK_MODEL`, `MODEL_CHECK_KEY`.

### Which protocol to use

| Your service | Protocol |
|---|---|
| Standard OpenAI-compatible (`/chat/completions`) | `completions` |
| OpenAI's newer Responses API (`/responses`) | `responses` |
| Anthropic-compatible (`/messages`) | `anthropic` |

Getting this wrong returns 404. If the service supports more than one, test `completions` first — it has the widest implementation coverage and the richest fingerprint signal.

## Self-test (no key, no internet required)

```bash
node scripts/selftest.cjs
```

34 assertions. It starts a local mock gateway and covers the three places where things most easily go wrong *silently*:

1. **URLs with a port** connect properly (the `127.0.0.1:8931` case)
2. The **Responses protocol** parses both content and reasoning length
3. **401 / 429 / non-JSON** are never mistaken for a model's answer

The mock gateway can also run standalone for manual experiments:

```bash
node scripts/mock-server.cjs --port 8787
# in another terminal:
MODEL_CHECK_KEY=x node scripts/probe.cjs --base http://127.0.0.1:8787/v1 --key-env MODEL_CHECK_KEY --model mock-model --n 6
```

The same suite runs in CI on Node 18, 20, and 24 — see [`.github/workflows/selftest.yml`](.github/workflows/selftest.yml). Because it needs no key and no network, CI has nothing to configure and nothing to leak.

It also validates `SKILL.md`'s frontmatter. That check exists for a specific reason: if the frontmatter is malformed, the skill **disappears silently** — the model never sees it and nothing reports an error. The validator rejects missing frontmatter, non-kebab-case names, missing or oversized descriptions, angle brackets in the description, a UTF-8 BOM, dangling `references/` links, and nested `SKILL.md` files.

## Credentials and safety

The tool never stores or transmits your key anywhere except to the `--base` endpoint you specify, and it redacts URL query strings before writing reports. Report files can still contain your base URL, request IDs, and raw model output — **review them before sharing, and don't commit them to public repos** (the bundled `.gitignore` excludes them by default). See [SECURITY.md](SECURITY.md).

## Using it as an agent skill

The repo root is the skill itself (`SKILL.md` + `references/` + `scripts/`). Drop it into any project skills directory that follows the `SKILL.md` convention — for example DeepSeek Harness's `.dsh/skills/`:

```bash
git clone https://github.com/mjxx00/model-check.git .dsh/skills/model-check
```

Or copy it to `~/.dsh/skills/model-check` (user-level, available everywhere).

Once installed, just ask your agent: "check whether this provider's `deepseek-v4-pro` is real" — it loads the skill and runs the full procedure.

> Skill layout requirement: `<root>/<name>/SKILL.md`, one level deep only. Nested `**/SKILL.md` files are not discovered.

## Design principles

**1. Failure is not evidence.**
`401`, `429`, timeouts, and non-JSON all count as *request failures*. They are listed separately and **excluded** from capability and fingerprint statistics. Treating "wrong key" as "dumb model" is the single most common way tools like this produce fake findings.

**2. Naming is only a suspicion.**
A gateway's own naming (`deepseek-v4`) being callable doesn't prove it's an official release — and it doesn't prove it's fake either. "I don't know whether that version exists" is never the same as "it doesn't exist".

**3. Sample size bounds your conclusion.**
20 samples reliably detects only pools accounting for more than ~15%. The report states the sample size, and the conclusion must say "not observed this time" rather than "doesn't exist".

**4. Conclusions must be reviewable.**
Every raw response is persisted to JSON, and each piece of evidence in the report points at a specific field. "It felt fake" is not an acceptable basis.

## Limitations

- **HTTP API models only.** Gemini's native `generateContent` needs to be mapped onto an OpenAI-compatible layer first
- **Cannot identify the upstream vendor with certainty.** API fields distinguish *implementations*, not companies. Confirming the vendor requires comparing against the official endpoint directly
- **Self-identification depends on the model's honesty.** Some models are trained to answer "I'm an AI assistant" no matter what, which disables phase 3 — leaving only phases 4 and 5
- **The naming list expires.** The "unreleased versions" list in `scripts/lib/naming-signals.json` needs manual upkeep

## Layout

```
.
├── SKILL.md                     Skill entry point (the body an agent loads)
├── README.md                    English README (this file)
├── README.zh-CN.md              Chinese README
├── SECURITY.md                  Credential handling and vulnerability reporting
├── references/
│   ├── evidence-scoring.md      Evidence tiers, verdict rules, honesty boundaries
│   └── fingerprints.md          Fingerprint tables, detection probability, probe set
├── scripts/
│   ├── probe.cjs                Main probe
│   ├── selftest.cjs             Offline self-test
│   ├── lint-skill.cjs           SKILL.md frontmatter validator
│   ├── mock-server.cjs          Local mock gateway
│   └── lib/
│       ├── http.cjs             Request layer (URL building, error classification, retry)
│       ├── parse.cjs            Response parsing (normalizes three protocol shapes)
│       ├── naming.cjs           Naming check
│       └── naming-signals.json  Naming rules (single source of truth)
├── evals/evals.json             Trigger and behaviour evaluation cases
└── .github/workflows/           CI: self-test on Node 18 / 20 / 24
```

## License

MIT, see [LICENSE](LICENSE).
