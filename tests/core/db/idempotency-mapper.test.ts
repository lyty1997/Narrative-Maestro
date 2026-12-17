/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 PostgreSQL 幂等记录映射对合法、遗留与未知 operation_type 的失败边界。
 */

import { describe, expect, it } from "vitest";
import { OPERATION_TYPES } from "@narrative-maestro/shared";

import type { idempotencyKeys } from "../../../packages/core/src/db/schema.ts";
import { toIdempotencyRecord } from "../../../packages/core/src/repositories/pg/mappers.ts";

type IdempotencyRow = typeof idempotencyKeys.$inferSelect;

function makeRow(operationType: string): IdempotencyRow {
  const now = new Date("2026-08-29T00:00:00.000Z");
  return {
    id: "00000000-0000-7000-8000-000000000001",
    tenantId: "00000000-0000-7000-8000-000000000002",
    userId: "00000000-0000-7000-8000-000000000003",
    operationType,
    idempotencyKey: `${operationType}:00000000-0000-7000-8000-000000000004`,
    requestHash: "a".repeat(64),
    operationContext: null,
    status: "processing",
    responseStatus: null,
    responseBody: null,
    resourceType: null,
    resourceId: null,
    errorCode: null,
    expiresAt: now,
    createdAt: now,
    updatedAt: now
  };
}

describe("toIdempotencyRecord operation_type 边界", () => {
  it.each(OPERATION_TYPES)("合法持久值映射为 domain OperationType：%s", (operation) => {
    expect(toIdempotencyRecord(makeRow(operation)).operationType).toBe(operation);
  });

  it.each([
    "project.update",
    "project.delete",
    "chapter.draft.save",
    "outline.update",
    "material.version.read",
    "cli.draft.adopt",
    "chapter.draft.adoption",
    "material.confirmation",
    "cli.context",
    "cli.submit",
    "future.operation"
  ])("遗留或未知持久值 fail loud：%s", (operationType) => {
    expect(() => toIdempotencyRecord(makeRow(operationType))).toThrow();
  });
});
