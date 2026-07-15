#!/usr/bin/env node
// osv-scanner 结果按严重度裁决依赖审计门禁（#39 gate）。
//
// 背景：npm 于 2026-07 退役 `/-/npm/v1/security/audits/quick`（及旧 fallback），返回 410 →
// `pnpm audit`（含 pnpm 10.30.2）整体报错退出，CI audit job 全仓变红。改用 osv-scanner（读 pnpm-lock.yaml、
// 查 osv.dev，不依赖 npm 退役端点）。osv-scanner 自身「查到任意漏洞即 exit 1」，本脚本承接其 --format=json 输出、
// 只在 HIGH / CRITICAL 时失败——对齐旧 `pnpm audit --audit-level high` 策略：high+ 立即阻断，moderate/low 放行
// （由 Dependabot 每周 PR 跟进，不让一条低危通告随机挂无关 PR）。
//
// 入参：osv-scanner `--format=json` 输出文件路径。
// fail-closed：文件缺失 / 非法 JSON → exit 1（宁可挂，也不把「没扫成功」当「没漏洞」放过）。
import { readFileSync } from "node:fs";

// CVSS 基础分 → 严重度标签（对齐 GHSA / npm audit 阈值）。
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

let report;
try {
  report = JSON.parse(readFileSync(path, "utf8"));
} catch (err) {
  // 报告读不到 / 非法 → osv-scanner 多半没跑成功；fail-closed。
  console.error(`✗ osv-scanner 报告不可用（${path}）：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

// 汇总每个（包@@漏洞 id）的严重度：优先 group.max_severity（osv-scanner 已聚合的 CVSS 基础分），
// 回退 vulnerability.database_specific.severity（GHSA 字符串 LOW/MODERATE/HIGH/CRITICAL）。按 key 去重。
const buckets = { CRITICAL: [], HIGH: [], MODERATE: [], LOW: [], NONE: [], UNKNOWN: [] };
const seen = new Set();

for (const result of report.results ?? []) {
  for (const pkg of result.packages ?? []) {
    const pkgName = pkg.package?.name ?? "?";
    // group.ids → 该 group 的 CVSS 聚合严重度映射。
    const cvssById = new Map();
    for (const group of pkg.groups ?? []) {
      const sev = severityFromCvss(group.max_severity ?? "");
      if (sev !== null) {
        for (const id of group.ids ?? []) cvssById.set(id, sev);
      }
    }
    for (const vuln of pkg.vulnerabilities ?? []) {
      const id = vuln.id ?? "?";
      const key = `${pkgName}@@${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let sev = cvssById.get(id) ?? null;
      if (sev === null) {
        const dbSev = String(vuln.database_specific?.severity ?? "").toUpperCase();
        // GHSA 用 MODERATE，CVSS 术语 MEDIUM，归一到 MODERATE。
        sev = dbSev === "MEDIUM" ? "MODERATE" : dbSev;
      }
      (buckets[sev] ?? buckets.UNKNOWN).push(`${pkgName} ${id}`);
    }
  }
}

const blocking = [...buckets.CRITICAL, ...buckets.HIGH];
const passing = [...buckets.MODERATE, ...buckets.LOW, ...buckets.NONE, ...buckets.UNKNOWN];
const total = seen.size;
const classified = total - buckets.UNKNOWN.length;

console.log(
  `osv-scanner 门禁汇总：CRITICAL ${buckets.CRITICAL.length} / HIGH ${buckets.HIGH.length} / ` +
    `MODERATE ${buckets.MODERATE.length} / LOW ${buckets.LOW.length} / ` +
    `NONE ${buckets.NONE.length} / UNKNOWN ${buckets.UNKNOWN.length}`
);

// fail-closed 守卫：有漏洞却一条都分不出级（全 UNKNOWN）——极可能是 osv-scanner 输出 schema 变了、
// max_severity / database_specific.severity 字段没读到，会把「没读懂严重度」误判成「没 high+」放绿（fail-open）。
// 宁可挂：exit 1 提示排查，别让 high+ 因解析漂移悄悄溜过。
if (total > 0 && classified === 0) {
  console.error(
    `✗ 扫到 ${total} 条漏洞却全部无法分级（schema 可能变动）——fail-closed 阻断，请核对 osv-scanner 输出字段。`
  );
  process.exit(1);
}
if (passing.length > 0) {
  // 放行项也打出来（可见但不阻断）：交 Dependabot 周更跟进。UNKNOWN（无 CVSS 且无 GHSA 严重度，多为
  // 保留态 CVE）不阻断以免噪音，但显式列出可见。
  console.log("· 放行（moderate/low/none/unknown，交 Dependabot 周更）：");
  for (const item of passing) console.log(`    ${item}`);
}
if (blocking.length > 0) {
  console.error("✗ 存在 high+ 漏洞（需立即处理，阻断本次 CI）：");
  for (const item of blocking) console.error(`    ${item}`);
  process.exit(1);
}
console.log("✓ 无 high/critical 漏洞，依赖审计门禁通过。");
process.exit(0);
