/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证深层 JSON 的语义、特殊键和失败行为。
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { stringifyJsonData, stringifyJsonWithFallback } from "../../apps/api/src/lib/stack-safe-json.ts";

describe("深层 JSON 输出", () => {
  it("有效 JSON 与原生序列化等价，保留转义、特殊键和共享值", () => {
    const special: unknown = JSON.parse('{"__proto__":{"key":"值\\n\\\""},"constructor":1}');
    const shared = [true, null, -0, 1.5, "\\测试"];
    const input = { special, left: shared, right: shared };
    expect(stringifyJsonData(input)).toBe(JSON.stringify(input));
    expect(JSON.parse(stringifyJsonData(input))).toEqual(JSON.parse(JSON.stringify(input)));
  });

  it("拒绝循环及无法表示为 JSON 的对象", () => {
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(() => stringifyJsonData(cycle)).toThrow();
    expect(() => stringifyJsonData({ bad: undefined })).toThrow();
    expect(() => stringifyJsonData({ date: new Date() })).toThrow();
    expect(() => stringifyJsonData({ bad: Infinity })).toThrow();
  });

  it("跨多个输出批次仍保持原生转义和错误语义", () => {
    const input = Array.from({ length: 5000 }, (_, index) => ({
      [`键${index}\\\"`]: index % 2 === 0 ? "值\n😀" : null
    }));
    expect(stringifyJsonData(input)).toBe(JSON.stringify(input));
    expect(() => stringifyJsonData([...input, { bad: undefined }])).toThrow(TypeError);
  });

  it("256 MiB 堆下完整读取 400 个带大 metadata 的同级节点", () => {
    const fixture = fileURLToPath(new URL("../helpers/outline-heap-probe.ts", import.meta.url));
    const result = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=256",
        "--disable-warning=ExperimentalWarning",
        "--experimental-transform-types",
        fixture
      ],
      { encoding: "utf8", maxBuffer: 20 * 1024 * 1024, timeout: 60_000 }
    );
    expect(result.error?.message, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(11 * 1024 * 1024);

    const body: unknown = JSON.parse(result.stdout);
    expect(typeof body).toBe("object");
    expect(body).not.toBeNull();
    const data: unknown = Reflect.get(Object(body), "data");
    expect(Reflect.get(Object(data), "project_id")).toBe("00000000-0000-7000-8000-000000000100");
    const nodes: unknown = Reflect.get(Object(data), "nodes");
    if (!Array.isArray(nodes)) throw new Error("响应缺少大纲节点数组");
    expect(nodes).toHaveLength(400);
    const expectedMetadata = JSON.stringify(
      Object.fromEntries(Array.from({ length: 3000 }, (_, index) => [`k${index}`, 0]))
    );
    for (const [index, node] of (nodes as readonly unknown[]).entries()) {
      expect(Reflect.get(Object(node), "id")).toBe(
        `00000000-0000-7000-8000-${(index + 1).toString(16).padStart(12, "0")}`
      );
      expect(JSON.stringify(Reflect.get(Object(node), "metadata"))).toBe(expectedMetadata);
      expect(Reflect.get(Object(node), "children")).toEqual([]);
    }
  }, 90_000);

  it("深层 metadata 不依赖调用栈，也不会丢失末端数据", () => {
    let value: unknown = "叶子";
    for (let index = 0; index < 12000; index += 1) value = { nested: value };
    let parsed: unknown = JSON.parse(stringifyJsonData(value));
    for (let index = 0; index < 12000; index += 1) {
      expect(parsed).toHaveProperty("nested");
      parsed = Reflect.get(Object(parsed), "nested");
    }
    expect(parsed).toBe("叶子");
  });

  it("优先保留原生 JSON 语义，并在栈不足时处理合法深层数据", () => {
    const normal = {
      date: new Date("2026-01-01T00:00:00Z"),
      omitted: undefined,
      array: [undefined, Infinity]
    };
    expect(stringifyJsonWithFallback(normal)).toBe(JSON.stringify(normal));
    expect(stringifyJsonWithFallback(undefined)).toBeUndefined();
    let deep: unknown = 7;
    for (let index = 0; index < 5000; index += 1) deep = { nested: deep };
    let parsed: unknown = JSON.parse(stringifyJsonWithFallback(deep) ?? "null");
    for (let index = 0; index < 5000; index += 1) parsed = Reflect.get(Object(parsed), "nested");
    expect(parsed).toBe(7);
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(() => stringifyJsonWithFallback(cycle)).toThrow(TypeError);
  });
});
