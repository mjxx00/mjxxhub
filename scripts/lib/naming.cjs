'use strict';

/**
 * 命名静态检查（第 1 步）。规则来自 naming-signals.json，不硬编码在代码里，
 * 这样「某版本发布了没」这种会过期的事实只需要改 JSON。
 *
 * 输出只有「疑点」，不下结论 —— 超前版本号可能是网关自有的模型 id，
 * 这和「官方是否存在该版本」是两件事。
 */

const fs = require('node:fs');
const path = require('node:path');

let cached = null;

function loadSignals(file) {
  if (cached && cached.file === file) return cached.data;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  cached = { file, data };
  return data;
}

function defaultSignalsPath() {
  return path.join(__dirname, 'naming-signals.json');
}

/**
 * @returns {{id: string, issues: Array<{kind: string, message: string, note?: string}>}}
 */
function checkNaming(model, signalsPath = defaultSignalsPath()) {
  const signals = loadSignals(signalsPath);
  const issues = [];

  for (const rule of signals.overreach || []) {
    // 不锚定开头：`anthropic/claude-opus-5` 这类带前缀的 id 同样命中
    const re = new RegExp(rule.pattern, 'i');
    if (re.test(model)) {
      issues.push({
        kind: 'overreach',
        message: `版本号疑似超前：命中 ${rule.subject}（${rule.vendor}）`,
        note: rule.note,
      });
    }
  }

  for (const rule of signals.spelling || []) {
    const re = new RegExp(rule.pattern);
    if (re.test(model)) {
      issues.push({
        kind: 'spelling',
        message: `拼写不规范：${rule.pattern}（官方写法 ${rule.correct}）`,
        note: rule.note,
      });
    }
  }

  const dateRule = signals.dateSuffix;
  if (dateRule && new RegExp(dateRule.pattern).test(model)) {
    issues.push({
      kind: 'date-suffix',
      message: 'id 带整日期后缀',
      note: dateRule.note,
    });
  }

  return { id: model, issues };
}

module.exports = { checkNaming, defaultSignalsPath };
