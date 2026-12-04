/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲数据库行的 metadata 到领域记录的收窄边界。
 */

import { describe, expect, it } from "vitest";

import type { outlines } from "../../../packages/core/src/db/schema.ts";
import { toOutlineRecord } from "../../../packages/core/src/repositories/pg/mappers.ts";

function makeRow(metadata: unknown): typeof outlines.$inferSelect {
  const now = new Date("2026-12-03T00:00:00.000Z");
  return {
    id: "00000000-0000-7000-8000-000000000001",
    tenantId: "00000000-0000-7000-8000-000000000002",
    projectId: "00000000-0000-7000-8000-000000000003",
    parentId: null,
    orderIndex: 0,
    nodeType: "act",
    title: "第一幕",
    body: "",
    metadata,
    revision: 1,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
}

describe("toOutlineRecord", () => {
  it("保留合法对象与节点字段", () => {
    const row = makeRow({ tone: "紧张", nested: { count: 2 } });
    expect(toOutlineRecord(row)).toEqual(row);
  });

  it("保留 JSON 中的特殊键，不静默丢失 metadata", () => {
    const metadata: unknown = JSON.parse('{"__proto__":{"sentinel":1},"constructor":"value"}');
    const result = toOutlineRecord(makeRow(metadata));
    expect(Object.hasOwn(result.metadata, "__proto__")).toBe(true);
    expect(JSON.stringify(result.metadata)).toBe('{"__proto__":{"sentinel":1},"constructor":"value"}');
  });

  it.each([null, [], "bad", 1, new Date()])("拒绝非普通 JSON 对象 metadata：%s", (value) => {
    expect(() => toOutlineRecord(makeRow(value))).toThrow();
  });
});
