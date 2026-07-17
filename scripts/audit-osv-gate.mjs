#!/usr/bin/env node

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：解析 osv-scanner 报告并按项目严重度口径裁决依赖审计门禁。
 */

// osv-scanner 结果按严重度裁决依赖审计门禁（#39 gate）。
//
// 背景：npm 于 2026-07 退役 `/-/npm/v1/security/audits/quick`（及旧 fallback）→ 返回 410，
// `pnpm audit`（含 pnpm 10.30.2）整体报错退出、CI audit job 全仓变红。改用 osv-scanner（读 pnpm-lock.yaml、
// 查 osv.dev，不依赖 npm 退役端点）。osv-scanner 自身「查到任意漏洞即 exit 1」，本脚本承接其 --format=json 输出、
// 只在 HIGH / CRITICAL 时失败——对齐旧 `pnpm audit --audit-level high` 策略：high+ 立即阻断，moderate/low 放行
// （由 Dependabot 每周 PR 跟进，不让一条低危通告随机挂无关 PR）。
//
// 分级口径：**优先 GHSA 严重度标签**（osv.dev `database_specific.severity`）——这正是旧 npm/pnpm audit 用的口径；
// 仅当某漏洞无 GHSA 标签时，才回退用 osv-scanner 聚合的 CVSS 基础分（`groups[].max_severity`）。
// 注意二者可能不一致：如 uuid GHSA-w5hq-g745-h8pq 的 CVSS_V3 为 7.5（按分算 high）但 GHSA 标签是 MODERATE——
// 忠实迁移沿用标签口径、不擅自把门禁收紧成 CVSS 阈值（那是另一个策略决定）。
//
// 入参：osv-scanner `--format=json` 输出文件路径。
// fail-closed：文件缺失 / 非法 JSON / 有漏洞却全无法分级（schema 漂移）→ exit 1（宁可挂，也不把「没读懂」当「没 high+」）。
import { readFileSync } from "node:fs";

/**
 * GHSA 严重度标签归一（osv.dev database_specific.severity：LOW / MODERATE / HIGH / CRITICAL；CVSS 术语 MEDIUM→MODERATE）。
 * @param {unknown} label
 * @returns {string | null} 归一后的标签，无法识别返回 null
 */
function severityFromLabel(label) {
  const s = String(label ?? "").toUpperCase();
  if (s === "CRITICAL" || s === "HIGH" || s === "LOW") return s;
  if (s === "MODERATE" || s === "MEDIUM") return "MODERATE";
  return null;
}

/**
 * CVSS 基础分 → 严重度（仅在无 GHSA 标签时回退用；对齐 GHSA/npm 阈值）。
 * @param {unknown} score CVSS 基础分（字符串或数字）
 * @returns {string | null} NaN → null
 */
function severityFromCvss(score) {
  const n = Number.parseFloat(String(score));
  if (Number.isNaN(n)) return null;
  if (n >= 9.0) return "CRITICAL";
  if (n >= 7.0) return "HIGH";
  if (n >= 4.0) return "MODERATE";
  if (n > 0) return "LOW";
  return "NONE";
}

const path = process.argv[2];
if (path === undefined) {
  console.error("用法：node audit-osv-gate.mjs <osv-scanner --format=json 的输出文件>");
  process.exit(1);
}

/** @type {unknown} */
let report;
try {
  report = JSON.parse(readFileSync(path, "utf8"));
} catch (err) {
  // 报告读不到 / 非法 → osv-scanner 多半没跑成功；fail-closed。
  console.error(`✗ osv-scanner 报告不可用（${path}）：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

if (
  typeof report !== "object" ||
  report === null ||
  !Object.hasOwn(report, "results") ||
  !Array.isArray(Reflect.get(report, "results"))
) {
  console.error(
    `✗ osv-scanner 报告结构无效（${path}）：顶层 results 必须是数组；扫描器可能执行失败或输出 schema 已变更。`
  );
  process.exit(1);
}

// 用 Map 存分级桶（避免 checkJs 下用字符串索引对象字面量报 no-index-signature）。
/** @type {Map<string, string[]>} */
const buckets = new Map([
  ["CRITICAL", []],
  ["HIGH", []],
  ["MODERATE", []],
  ["LOW", []],
  ["NONE", []],
  ["UNKNOWN", []]
]);
/** @param {string} name @returns {string[]} */
function bucketFor(name) {
  let b = buckets.get(name);
  if (b === undefined) {
    b = [];
    buckets.set(name, b);
  }
  return b;
}

const seen = new Set();
const results = /** @type {any[]} */ (Reflect.get(report, "results"));
for (const result of results) {
  for (const pkg of result?.packages ?? []) {
    const pkgName = pkg?.package?.name ?? "?";
    // group.ids → 该 group 的 CVSS 聚合分严重度（回退用）。
    /** @type {Map<string, string>} */
    const cvssById = new Map();
    for (const group of pkg?.groups ?? []) {
      const sev = severityFromCvss(group?.max_severity ?? "");
      if (sev !== null) {
        for (const id of group?.ids ?? []) cvssById.set(id, sev);
      }
    }
    for (const vuln of pkg?.vulnerabilities ?? []) {
      const id = vuln?.id ?? "?";
      const key = `${pkgName}@@${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // 优先 GHSA 标签，标签缺失才回退 CVSS 聚合分。
      const sev = severityFromLabel(vuln?.database_specific?.severity) ?? cvssById.get(id) ?? "UNKNOWN";
      bucketFor(sev).push(`${pkgName} ${id}`);
    }
  }
}

const blocking = [...bucketFor("CRITICAL"), ...bucketFor("HIGH")];
const passing = [
  ...bucketFor("MODERATE"),
  ...bucketFor("LOW"),
  ...bucketFor("NONE"),
  ...bucketFor("UNKNOWN")
];
const total = seen.size;
const classified = total - bucketFor("UNKNOWN").length;

console.log(
  `osv-scanner 门禁汇总：CRITICAL ${bucketFor("CRITICAL").length} / HIGH ${bucketFor("HIGH").length} / ` +
    `MODERATE ${bucketFor("MODERATE").length} / LOW ${bucketFor("LOW").length} / ` +
    `NONE ${bucketFor("NONE").length} / UNKNOWN ${bucketFor("UNKNOWN").length}`
);
if (passing.length > 0) {
  console.log("· 放行（moderate/low/none/unknown，交 Dependabot 周更）：");
  for (const item of passing) console.log(`    ${item}`);
}

// fail-closed 守卫：有漏洞却一条都分不出级（全 UNKNOWN）——极可能是 osv-scanner 输出 schema 变了、
// database_specific.severity / max_severity 字段没读到，会把「没读懂严重度」误判成「没 high+」放绿。宁可挂。
if (total > 0 && classified === 0) {
  console.error(
    `✗ 扫到 ${total} 条漏洞却全部无法分级（schema 可能变动）——fail-closed 阻断，请核对 osv-scanner 输出字段。`
  );
  process.exit(1);
}

if (blocking.length > 0) {
  console.error("✗ 存在 high+ 漏洞（需立即处理，阻断本次 CI）：");
  for (const item of blocking) console.error(`    ${item}`);
  process.exit(1);
}
console.log("✓ 无 high/critical 漏洞，依赖审计门禁通过。");
process.exit(0);
