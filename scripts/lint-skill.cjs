#!/usr/bin/env node
'use strict';

/**
 * SKILL.md 结构校验
 *
 * 为什么值得单独做：SKILL.md 的 frontmatter 写坏时，技能会**静默地从技能目录里消失** ——
 * 模型看不到它，也不会有任何报错。这类失败没有声音，只能靠工具检查。
 *
 * 校验规则依据 DSH 的 skill-filesystem 实现：
 *   - 必须有以 --- 开头并闭合的 YAML frontmatter
 *   - name 必填、kebab-case、≤64 字符
 *   - description 必填、≤500 字符（模型目录上限）、不含尖括号
 *   - 不允许 BOM（会导致整份 frontmatter 解析失败）
 *   - 正文引用的 references/ scripts/ evals/ 路径必须存在
 *   - 不允许嵌套 SKILL.md（只扫描一层，发现不到）
 *
 * 用法：
 *   node scripts/lint-skill.cjs [目录]     默认当前目录
 *
 * 作为模块使用：
 *   const { validateSkill } = require('./lint-skill.cjs')
 *   const r = validateSkill(dir)   // { ok, problems, notes }
 */

const fs = require('node:fs');
const path = require('node:path');

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DESC_MAX = 500;
const NAME_MAX = 64;
const DESC_MIN_SUGGESTED = 40;

/**
 * 校验一个技能目录。
 * @param {string} rootDir 技能根目录（其下应有 SKILL.md）
 * @returns {{ok: boolean, problems: string[], notes: string[], skillPath: string}}
 */
function validateSkill(rootDir) {
  const problems = [];
  const notes = [];
  const skillPath = path.join(rootDir, 'SKILL.md');

  if (!fs.existsSync(skillPath)) {
    return { ok: false, problems: ['SKILL.md 不存在'], notes, skillPath };
  }

  const raw = fs.readFileSync(skillPath, 'utf8');

  // BOM 会让 frontmatter 解析直接失败
  if (raw.charCodeAt(0) === 0xfeff) {
    problems.push('SKILL.md 带 UTF-8 BOM —— 多数 frontmatter 解析器会因此整份忽略该技能');
  }

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw);
  if (!fmMatch) {
    problems.push('没有合法的 YAML frontmatter：文件必须以 "---" 开头，并有闭合的 "---" 行');
    return { ok: false, problems, notes, skillPath };
  }

  const fm = fmMatch[1];
  const body = raw.slice(fmMatch[0].length);

  // ---- name ----
  const nameMatch = /^name:\s*(.+)$/m.exec(fm);
  if (!nameMatch) {
    problems.push('frontmatter 缺少 name');
  } else {
    const name = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
    if (!NAME_RE.test(name)) {
      problems.push(`name "${name}" 不符合 kebab-case（只允许小写字母、数字，用单个连字符分隔）`);
    }
    if (name.length > NAME_MAX) {
      problems.push(`name 长度 ${name.length} 超过上限 ${NAME_MAX}`);
    }
    const dirName = path.basename(path.resolve(rootDir));
    if (name && dirName !== name) {
      notes.push(`目录名 "${dirName}" 与 name "${name}" 不同（安装时需按 name 建目录）`);
    }
  }

  // ---- description ----
  const descMatch = /^description:\s*([\s\S]*?)(?=\n[a-zA-Z-]+:\s|\s*$)/m.exec(fm);
  if (!descMatch) {
    problems.push('frontmatter 缺少 description —— 它是技能被调用的唯一依据');
  } else {
    const desc = descMatch[1].trim().replace(/^['"]|['"]$/g, '');
    if (desc.length > DESC_MAX) {
      problems.push(`description ${desc.length} 字符，超过模型目录上限 ${DESC_MAX}`);
    }
    if (/[<>]/.test(desc)) {
      problems.push('description 含尖括号 < 或 >，目录会做 XML 转义，建议改写');
    }
    if (desc.length < DESC_MIN_SUGGESTED) {
      notes.push(`description 只有 ${desc.length} 字符，触发准确率可能偏低`);
    }
    notes.push(`description 长度 ${desc.length} 字符（上限 ${DESC_MAX}）`);
  }

  // ---- 正文引用的资源是否存在 ----
  const refs = new Set();
  for (const m of body.matchAll(/`(references\/[\w.-]+\.md|scripts\/[\w./-]+|evals\/[\w.-]+)`/g)) {
    refs.add(m[1]);
  }
  for (const r of refs) {
    if (!fs.existsSync(path.join(rootDir, r))) {
      problems.push(`正文引用了不存在的文件: ${r}`);
    }
  }
  if (refs.size) notes.push(`正文引用的资源均存在: ${[...refs].sort().join(', ')}`);
  notes.push(`正文 ${body.split(/\r?\n/).length} 行`);

  // ---- 嵌套 SKILL.md ----
  const nested = [];
  (function walk(d, depth) {
    if (depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name === 'SKILL.md' && path.resolve(p) !== path.resolve(skillPath)) nested.push(p);
    }
  })(rootDir, 0);

  if (nested.length) {
    problems.push(
      `发现嵌套 SKILL.md（一层扫描不会发现它们）: ${nested.map((p) => path.relative(rootDir, p)).join(', ')}`,
    );
  }

  return { ok: problems.length === 0, problems, notes, skillPath };
}

module.exports = { validateSkill, NAME_RE, DESC_MAX, NAME_MAX };

// ---------------------------------------------------------------- CLI

if (require.main === module) {
  const target = process.argv[2] || process.cwd();
  const { ok, problems, notes, skillPath } = validateSkill(target);

  console.log(`SKILL.md 结构校验: ${path.relative(process.cwd(), skillPath) || skillPath}`);
  for (const n of notes) console.log('  · ' + n);

  if (!ok) {
    console.log('\n问题:');
    for (const p of problems) console.log('  ✗ ' + p);
    console.log(`\n共 ${problems.length} 项不合规。`);
    process.exit(1);
  }

  console.log('\n✓ 合规');
}
