/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 JSON 规范化的兼容哈希与深层数据安全。
 */

import { describe, expect, it } from "vitest";

import { canonicalJson, jsonValuesEqual } from "../../packages/core/src/services/json-semantics.ts";
import { computeRequestHash } from "../../packages/core/src/services/request-hash.ts";

// 作为兼容基线保留旧算法，用有限深度输入逐项对照；不用于生产或深树测试。
function legacyCanonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (Array.isArray(value))
    return `[${value.map((item) => legacyCanonical(item === undefined ? null : item)).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${legacyCanonical(item)}`)
      .join(",")}}`;
  }
  return "null";
}

describe("JSON 规范化兼容与深度", () => {
  it("与原算法对照常见 JSON、特殊键及非 JSON 兼容值", () => {
    const sparse: unknown[] = [];
    sparse.length = 3;
    sparse[0] = undefined;
    sparse[2] = undefined;
    const cases: unknown[] = [
      null,
      undefined,
      true,
      false,
      '转义\n"',
      -0,
      NaN,
      Infinity,
      42n,
      [],
      {},
      [1, undefined, null, { b: 2, a: 1 }],
      sparse,
      { b: [3, { z: "值", a: null }], a: { ["__proto__"]: { value: 1 }, missing: undefined } }
    ];
    for (const value of cases) expect(canonicalJson(value)).toBe(legacyCanonical(value));
  });

  it("已发布的创建意图 canonical 与 request hash 不变", () => {
    const command = {
      projectId: "abc",
      parentId: null,
      metadata: { ["__proto__"]: { z: 2 }, a: [-0, true, null, "x"] },
      nodeType: "act",
      title: "测试",
      body: ""
    };
    expect(canonicalJson(command)).toBe(
      '{"body":"","metadata":{"__proto__":{"z":2},"a":[0,true,null,"x"]},"nodeType":"act","parentId":null,"projectId":"abc","title":"测试"}'
    );
    expect(computeRequestHash("outline.create", command)).toBe(
      "d976a2084fc86bf5aeb1cf892e4ee847f95ccc99dd8e9bbb4ef3da44eadffed7"
    );
  });

  it("固定种子的 1,000 组嵌套 JSON 与旧规范化字节一致", () => {
    let state = 20261203;
    const next = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };
    const value = (depth: number): unknown => {
      const variant = next() % (depth === 0 ? 5 : 7);
      if (variant === 0) return null;
      if (variant === 1) return Boolean(next() % 2);
      if (variant === 2) return (next() % 2000) - 1000;
      if (variant === 3) return `值-${String(next() % 100)}\n`;
      if (variant === 4) return -0;
      if (variant === 5) return Array.from({ length: next() % 4 }, () => value(depth - 1));
      const result: Record<string, unknown> = {};
      for (let index = 0, count = next() % 4; index < count; index += 1) {
        const key = ["__proto__", "b", "a", "构造"][next() % 4] ?? "a";
        Object.defineProperty(result, key, { value: value(depth - 1), enumerable: true, configurable: true });
      }
      return result;
    };
    for (let index = 0; index < 1000; index += 1) {
      const sample = value(4);
      expect(canonicalJson(sample)).toBe(legacyCanonical(sample));
    }
  });

  it("12,000 层可比较且循环明确失败，共享引用仍合法", () => {
    let left: unknown = "末端";
    let right: unknown = "末端";
    for (let index = 0; index < 12000; index += 1) {
      left = { nested: left };
      right = { nested: right };
    }
    expect(jsonValuesEqual(left, right)).toBe(true);
    expect(jsonValuesEqual(left, {})).toBe(false);
    const shared = { value: 1 };
    expect(canonicalJson({ left: shared, right: shared })).toBe('{"left":{"value":1},"right":{"value":1}}');
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(() => canonicalJson(cycle)).toThrow(TypeError);
  });
});
