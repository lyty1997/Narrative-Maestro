#!/usr/bin/env node

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：检查 docs 内 Markdown 文件与章节引用是否完整有效。
 */

// docs/ 跨文档引用完整性检查器
// 直击"文档漂移"主症状：改了 spec 章节号 / 文件名后，散落各处的引用悬空。
//
// 检查项：
//   E1 文件引用    xxx.md            → 目标文件可解析（支持 4 种路径写法 + 裸文件名）
//   E2 章节引用    xxx.md §N.N       → 目标文件存在 + 该编号标题真实存在
//   W2 同文件锚点  ](#slug)          → 当前文件有该标题锚点
//
// 注：不检查"无文件名的裸 §N"——本仓库写法里它常指向别的文件（如 "xxx.md §3.1 / §6.2" 的后续段），
//     假阳性过高。约定：跨文件章节引用必须带文件名（xxx.md §N）；裸 §N 视为本文件内部锚，不校验。
//
// 退出码：发现 E*（error）= 1；只有 W*（warn）或全干净 = 0。
// 用法：node scripts/check-doc-links.mjs   （从仓库根运行）
//
// 类型：本脚本纳入根 tsconfig 的 strict checkJs 类型图，全程 JSDoc 标注（与 runtime-check.mjs 同约定）。

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, resolve, relative, basename } from "node:path";

const REPO_ROOT = process.cwd();
const DOCS_ROOT = resolve(REPO_ROOT, "docs");

/**
 * 递归收集 docs/ 下所有 .md 绝对路径
 * @param {string} dir
 * @returns {string[]}
 */
function collectMarkdown(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectMarkdown(full));
    else if (name.endsWith(".md")) out.push(full);
  }
  return out;
}

const allDocs = collectMarkdown(DOCS_ROOT);

/** @type {Map<string, string[]>} basename → 绝对路径列表（判重名歧义） */
const byBasename = new Map();
for (const f of allDocs) {
  const b = basename(f);
  const list = byBasename.get(b) ?? [];
  list.push(f);
  byBasename.set(b, list);
}

/**
 * GitHub 风格标题锚点 slug：小写、去标点、空格转连字符、保留中文与数字
 * @param {string} text
 * @returns {string}
 */
function toSlug(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

/** @typedef {Readonly<{ sections: Set<string>; slugs: Set<string> }>} Headings */

/** @type {Map<string, Headings>} */
const headingCache = new Map();

/**
 * 解析单文件标题：返回点分编号集合与锚点集合
 * @param {string} absFile
 * @returns {Headings}
 */
function parseHeadings(absFile) {
  const cached = headingCache.get(absFile);
  if (cached !== undefined) return cached;
  /** @type {Set<string>} */
  const sections = new Set();
  /** @type {Set<string>} */
  const slugs = new Set();
  const lines = readFileSync(absFile, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const m = /^#{1,6}\s+(.*)$/.exec(line);
    if (m === null) continue;
    const heading = m[1];
    if (heading === undefined) continue;
    const text = heading.trim();
    slugs.add(toSlug(text));
    const num = /^(\d+(?:\.\d+)*)\b/.exec(text); // 行首点分编号，如 8.2.1
    if (num !== null && num[1] !== undefined) sections.add(num[1]);
  }
  /** @type {Headings} */
  const result = { sections, slugs };
  headingCache.set(absFile, result);
  return result;
}

/** @typedef {Readonly<{ file: string | null; ambiguous: boolean }>} ResolveResult */

/**
 * 把一条引用路径解析成实际文件（按本仓库 4 种约定 + 裸文件名兜底）
 * @param {string} refPath
 * @param {string} fromFile
 * @returns {ResolveResult}
 */
function resolveFile(refPath, fromFile) {
  const tries = [
    resolve(dirname(fromFile), refPath), // 相对引用文件
    resolve(REPO_ROOT, refPath), // docs/... 仓库根
    resolve(DOCS_ROOT, refPath) // backend/... docs 根
  ];
  for (const c of tries) {
    if (existsSync(c) && statSync(c).isFile()) return { file: c, ambiguous: false };
  }
  // 裸文件名兜底（本仓库大量用 `reviewer-spec.md §x` 这种不带路径的写法）
  const hits = byBasename.get(basename(refPath));
  if (hits !== undefined && hits.length === 1) return { file: hits[0] ?? null, ambiguous: false };
  if (hits !== undefined && hits.length > 1) return { file: null, ambiguous: true };
  return { file: null, ambiguous: false };
}

/** @type {string[]} */
const errors = [];
/** @type {string[]} */
const warns = [];

/**
 * @param {string} f
 * @returns {string}
 */
const rel = (f) => relative(REPO_ROOT, f).replaceAll("\\", "/");

const MD_REF = /([A-Za-z0-9_][\w./-]*\.md)(\s*§\s*(\d+(?:\.\d+)*))?/g;
const MD_LINK = /\]\(([^)]+)\)/g;

// 占位示例文件名（约定说明里的 <name>-spec.md / ../target/xxx.md / 章节正文示例 ch001.md），非真实引用
/**
 * @param {string} base
 * @returns {boolean}
 */
const isPlaceholder = (base) =>
  base.includes("xxx") ||
  base === "spec.md" ||
  /^ch\d+\.md$/.test(base) || // 章节正文示例文件名（git 布局举例）
  /^project_.*\.md$/.test(base); // 私有 memory 讨论记录（不在 docs/ 仓库内，决策表里的非正式指针）

for (const file of allDocs) {
  // archive/ 是 append-only 工程历史（README 规定不回写），其引用本就指向已删文件/旧章节号，不参与漂移检查
  if (rel(file).startsWith("docs/archive/")) continue;
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((line, i) => {
    const ln = i + 1;
    for (const m of line.matchAll(MD_REF)) {
      const refPath = m[1];
      if (refPath === undefined) continue;
      const section = m[3];
      if (isPlaceholder(basename(refPath))) continue;
      const { file: target, ambiguous } = resolveFile(refPath, file);
      if (ambiguous) {
        errors.push(`${rel(file)}:${ln}  [E1] 文件名歧义（多处同名）：${refPath}`);
        continue;
      }
      if (target === null) {
        errors.push(`${rel(file)}:${ln}  [E1] 引用的文件不存在：${refPath}`);
        continue;
      }
      if (section !== undefined) {
        const { sections } = parseHeadings(target);
        if (!sections.has(section)) {
          errors.push(`${rel(file)}:${ln}  [E2] §${section} 在 ${rel(target)} 中无对应编号标题`);
        }
      }
    }

    for (const m of line.matchAll(MD_LINK)) {
      const target = m[1];
      if (target === undefined) continue;
      if (!target.startsWith("#")) continue; // 文件链接已由 MD_REF 覆盖
      const slug = target.slice(1);
      const { slugs } = parseHeadings(file);
      if (!slugs.has(slug)) {
        warns.push(`${rel(file)}:${ln}  [W2] 锚点 #${slug} 在当前文件无对应标题`);
      }
    }
  });
}

/**
 * @param {readonly string[]} arr
 * @returns {string[]}
 */
const sortUniq = (arr) => [...new Set(arr)].sort();
const E = sortUniq(errors);
const W = sortUniq(warns);

console.log(`扫描 ${allDocs.length} 份 markdown。\n`);
if (E.length) {
  console.log(`❌ ERROR（${E.length}）— 悬空引用，必须修：`);
  for (const e of E) console.log("  " + e);
  console.log("");
}
if (W.length) {
  console.log(`⚠️  WARN（${W.length}）— 建议核对：`);
  for (const w of W) console.log("  " + w);
  console.log("");
}
if (!E.length && !W.length) console.log("✅ 全部引用完整，无悬空。");

process.exit(E.length ? 1 : 0);
