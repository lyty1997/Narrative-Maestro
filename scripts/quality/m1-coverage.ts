/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对 V8 报告的源文件全集，按 M1 模块统计行和分支的实际分子与分母。
 */
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const core = "packages/core/src/";
const service = core + "services/";
const pg = core + "repositories/pg/";
const llm = "packages/llm/src/";
const api = "apps/api/src/";
const shared = "packages/shared/src/";
const tenantContext = [core + "context", api + "middleware/auth-boundary", core + "db/transaction"];
const metering = [llm + "cost", llm + "metered-call"];

// 对齐实施计划 §4.5 和 TypeScript 测试规则。跨模块复用的文件只在各自模块内计一次。
const modules: [string, number, string[]][] = [
  ["TenantContext", 70, tenantContext],
  [
    "Project",
    70,
    [
      service + "project-service",
      service + "git-repo-provisioner",
      pg + "project-repository",
      pg + "volume-repository"
    ]
  ],
  ["Chapter", 70, [service + "chapter-*", pg + "chapter-*"]],
  ["usage ledger", 70, [pg + "usage-repository"]],
  ["EventStore", 80, [pg + "eventstore-repository"]],
  ["Gitea client", 70, [core + "adapters/gitea/client"]],
  [
    "Agent 骨架",
    70,
    [
      service + "tool-registry",
      service + "context-orchestrator",
      service + "director-*",
      service + "writer-*",
      service + "reviewer-*"
    ]
  ],
  [
    "Auth",
    80,
    [
      api + "middleware/auth-boundary",
      api + "middleware/csrf",
      api + "routes/auth",
      service + "auth-service",
      pg + "auth-repository"
    ]
  ],
  ["Tenant", 80, [...tenantContext, pg + "tenant-*"]],
  ["LLM Gateway", 80, [llm + "gateway", llm + "gateway-factory", llm + "provider-error", ...metering]],
  [
    "状态机",
    80,
    [
      shared + "api/common",
      service + "director-service",
      pg + "conversation-repository",
      service + "chapter-service-support",
      service + "chapter-review-decision",
      service + "writer-generation-service",
      service + "reviewer-service",
      pg + "chapter-repository"
    ]
  ],
  ["Context Orchestrator", 80, [service + "context-orchestrator"]]
];

const metric = z
  .object({ covered: z.int().nonnegative(), total: z.int().nonnegative() })
  .refine((n) => n.covered <= n.total, "覆盖数不能大于总数");
const counts = z.object({ lines: metric, branches: metric });
type Counts = z.infer<typeof counts>;

export function sumCoverage(report: Record<string, unknown>, files: readonly string[]): Counts {
  if (!files.length) throw new Error("模块未匹配任何文件");
  const sum = { lines: { covered: 0, total: 0 }, branches: { covered: 0, total: 0 } };
  for (const file of new Set(files)) {
    if (!Object.hasOwn(report, file)) throw new Error("覆盖率报告缺少源码 " + file);
    const row = counts.parse(report[file]);
    for (const key of ["lines", "branches"] as const) {
      sum[key].covered += row[key].covered;
      sum[key].total += row[key].total;
    }
  }
  return sum;
}

export function fraction({ covered, total }: Counts["lines"]): string {
  if (!total) return "0/0（无可执行项）";
  const pct = Math.floor((10000 * covered) / total) / 100;
  return `${covered}/${total} (${pct.toFixed(2)}%)`;
}

function sourceFiles(pattern: string): string[] {
  const files = globSync(pattern + ".ts").filter((file) => !file.endsWith(".d.ts"));
  if (!files.length) throw new Error("源文件清单已失效 " + pattern);
  return files.map((file) => resolve(file));
}

export function summarize(input: unknown): string {
  const report = z.record(z.string(), z.unknown()).parse(input);
  const all = [core, llm, api, shared].flatMap((root) => sourceFiles(root + "**/*"));
  const actual = sumCoverage(report, all);
  const total = counts.parse(report["total"]);
  if (Object.keys(report).length !== all.length + 1 || !isDeepStrictEqual(actual, total)) {
    throw new Error("文件范围或汇总数字与 V8 报告不符");
  }
  const rows = ["| 模块 | 目标 | 行 | 分支 |", "|---|---|---|---|"];
  for (const [name, goal, patterns] of modules) {
    const row = sumCoverage(report, patterns.flatMap(sourceFiles));
    rows.push(`| ${name} | ${goal}% | ${fraction(row.lines)} | ${fraction(row.branches)} |`);
  }
  rows.push(
    `| 四个源码目录（${all.length} 个文件） | — | ${fraction(total.lines)} | ${fraction(total.branches)} |`
  );
  return rows.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = process.argv[2];
  if (!path) throw new Error("请提供 coverage-summary.json 路径");
  console.log(summarize(JSON.parse(readFileSync(path, "utf8"))));
}
