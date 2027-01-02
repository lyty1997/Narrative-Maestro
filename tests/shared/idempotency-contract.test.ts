/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证持久幂等 OperationType 的精确闭集、根出口与源码单一所有权。
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { OPERATION_TYPES, OperationTypeSchema, type OperationType } from "@narrative-maestro/shared";

const EXPECTED_OPERATION_TYPES = [
  "project.create",
  "chapter.create",
  "chapter.draft.discard",
  "chapter.publish",
  "chapter.revert",
  "chapter.generate",
  "chapter.review",
  "chapter.review.decision.create",
  "director.message.create",
  "project.stage.advance",
  "outline.create",
  "outline.delete",
  "rule.create",
  "cli.grant.create",
  "cli.grant.extend",
  "cli.grant.revoke",
  "cli.contribution.create",
  "cli.catalog.authorize",
  "cli.catalog.revoke",
  "cli.director.chat",
  "cli.director.reply",
  "material.confirm",
  "material.version.create",
  "chapter.draft.adopt",
  "cli.grant.activity",
  "cli.grant.renew",
  "cli.grant.end"
] as const satisfies readonly OperationType[];

const ADDED_OPERATION_TYPES = [
  "material.confirm",
  "material.version.create",
  "chapter.draft.adopt",
  "chapter.draft.discard",
  "outline.create",
  "outline.delete",
  ...EXPECTED_OPERATION_TYPES.filter((name) => name.startsWith("cli."))
] as const;

const REMOVED_OPERATION_TYPES = [
  "project.update",
  "project.delete",
  "chapter.draft.save",
  "outline.update"
] as const;

function listTypeScriptSources(directory: string): readonly string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "dist" && entry.name !== "node_modules" && entry.name !== ".next") {
        files.push(...listTypeScriptSources(absolutePath));
      }
      continue;
    }
    if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
      files.push(absolutePath);
    }
  }
  return files;
}

const REPO_ROOT = process.cwd();
const PRODUCTION_SOURCES = ["apps", "packages"].flatMap((directory) =>
  listTypeScriptSources(path.join(REPO_ROOT, directory))
);

function relativeSourcesMatching(pattern: RegExp): readonly string[] {
  return PRODUCTION_SOURCES.filter((file) => pattern.test(readFileSync(file, "utf8"))).map((file) =>
    path.relative(REPO_ROOT, file).split(path.sep).join("/")
  );
}

describe("OperationType 持久幂等 ABI", () => {
  it("三项作者写操作与 API §10.3 的对应 POST 精确对齐", () => {
    const doc = readFileSync(path.join(REPO_ROOT, "docs/backend/api/m1-api-contract.md"), "utf8");
    const section = doc.split("### 10.3 ")[1]?.split("### 10.4 ")[0] ?? "";
    for (const [endpoint, operation] of [
      [".../versions", "material.version.create"],
      [".../confirmations", "material.confirm"],
      ["C/draft/adoptions", "chapter.draft.adopt"]
    ] as const) {
      const row = section.split("\n").find((line) => line.includes("`POST " + endpoint + "`"));
      const cell = row?.split("|")[1] ?? "";
      const [paths, names] = cell.split(" · ");
      const index = paths?.split("、").findIndex((entry) => entry.includes("`POST " + endpoint + "`")) ?? -1;
      expect(index).toBeGreaterThanOrEqual(0);
      expect(names?.trim().split("、")[index]).toBe("`" + operation + "`");
      expect(OperationTypeSchema.parse(operation)).toBe(operation);
    }
  });
  it("本机写操作与 API §10.7 精确对应", () => {
    const doc = readFileSync(path.join(REPO_ROOT, "docs/backend/api/m1-api-contract.md"), "utf8");
    const section = doc.split("### 10.7 ")[1]?.split("## 关联文档")[0] ?? "";
    const commands = [...section.matchAll(/`(cli\.[a-z_]+\.[a-z_]+)`/gu)].map((match) => match[1]);
    expect(OPERATION_TYPES.filter((name) => name.startsWith("cli.")).sort()).toEqual(
      [...new Set(commands)].sort()
    );
  });
  it("事务契约 §8 定义的操作顺序与根出口一致", () => {
    const doc = readFileSync(
      path.join(REPO_ROOT, "docs/backend/data/repository-and-transaction-contract.md"),
      "utf8"
    );
    const block = /type OperationType =([^;]+);/u.exec(doc)?.[1] ?? "";
    expect([...block.matchAll(/"([^"]+)"/gu)].map((match) => match[1])).toEqual(OPERATION_TYPES);
  });
  it("OPERATION_TYPES 与 schema options 精确等于冻结的有序闭集", () => {
    expect(OPERATION_TYPES).toEqual(EXPECTED_OPERATION_TYPES);
    expect(OperationTypeSchema.options).toEqual(EXPECTED_OPERATION_TYPES);
  });

  it.each(ADDED_OPERATION_TYPES)("根出口接受新增持久 operation：%s", (operationType) => {
    const parsed: OperationType = OperationTypeSchema.parse(operationType);
    expect(parsed).toBe(operationType);
  });

  it.each([
    ...REMOVED_OPERATION_TYPES,
    "material.version.read",
    "cli.draft.adopt",
    "chapter.draft.adoption",
    "material.confirmation",
    "cli.context",
    "cli.project.search",
    "cli.receipt",
    "cli.director.history",
    "cli.review.approve",
    "cli.submit",
    "future.operation",
    "Project.create",
    "project/create",
    ""
  ])("拒绝遗留、未知或非法 operation：%s", (operationType) => {
    expect(OperationTypeSchema.safeParse(operationType).success).toBe(false);
  });

  it("OperationType 的元组、schema 与类型只由 idempotency.ts 定义", () => {
    const owner = ["packages/shared/src/idempotency.ts"];
    expect(relativeSourcesMatching(/\bOPERATION_TYPES\s*=/)).toEqual(owner);
    expect(relativeSourcesMatching(/\bOperationTypeSchema\s*=/)).toEqual(owner);
    expect(relativeSourcesMatching(/\b(?:type|interface)\s+OperationType\b/)).toEqual(owner);
  });

  it.each(REMOVED_OPERATION_TYPES)("production source 不再包含遗留 operation literal：%s", (stale) => {
    const escaped = stale.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const standaloneLiteral = new RegExp(`(?<![a-z0-9_.])${escaped}(?![a-z0-9_.])`);
    expect(relativeSourcesMatching(standaloneLiteral)).toEqual([]);
  });
});
