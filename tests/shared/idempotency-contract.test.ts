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
  "cli.grant.revoke"
] as const satisfies readonly OperationType[];

const ADDED_OPERATION_TYPES = ["chapter.draft.discard", "outline.create", "outline.delete"] as const;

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
    path.relative(REPO_ROOT, file)
  );
}

describe("OperationType 持久幂等 ABI", () => {
  it("OPERATION_TYPES 与 schema options 精确等于冻结的有序闭集", () => {
    expect(OPERATION_TYPES).toEqual(EXPECTED_OPERATION_TYPES);
    expect(OperationTypeSchema.options).toEqual(EXPECTED_OPERATION_TYPES);
  });

  it.each(ADDED_OPERATION_TYPES)("根出口接受新增持久 operation：%s", (operationType) => {
    const parsed: OperationType = OperationTypeSchema.parse(operationType);
    expect(parsed).toBe(operationType);
  });

  it.each([...REMOVED_OPERATION_TYPES, "future.operation", "Project.create", "project/create", ""])(
    "拒绝遗留、未知或非法 operation：%s",
    (operationType) => {
      expect(OperationTypeSchema.safeParse(operationType).success).toBe(false);
    }
  );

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
