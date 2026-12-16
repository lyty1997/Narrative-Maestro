/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证覆盖率核查不会漏掉零命中实现、平均文件百分比或重复计算文件。
 */
import { globSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { fraction, sumCoverage, summarize } from "../../scripts/quality/m1-coverage.ts";

function row(covered: number, total: number) {
  return { lines: { covered, total }, branches: { covered: 0, total: 0 } };
}

describe("M1 覆盖率核查", () => {
  it("按分子分母汇总，重复匹配同一路径不增加权重", () => {
    const result = sumCoverage({ a: row(1, 1), b: row(0, 99) }, ["a", "a", "b"]);
    expect(fraction(result.lines)).toBe("1/100 (1.00%)");
    expect(fraction(result.branches)).toBe("0/0（无可执行项）");
    expect(fraction({ covered: 187, total: 234 })).toBe("187/234 (79.91%)");
  });

  it("缺失源码和失效的匹配规则不能静默算作已覆盖", () => {
    expect(() => sumCoverage({ a: row(1, 1) }, ["a", "b"])).toThrow("缺少源码 b");
    expect(() => sumCoverage({}, [])).toThrow("未匹配");
  });

  it.each([
    [-1, 1],
    [2, 1],
    [0.1, 1]
  ])("拒绝非法计数 %s/%s", (covered, total) => {
    expect(() => sumCoverage({ a: row(covered, total) }, ["a"])).toThrow();
  });

  it("从源码目录校验完整报告，能识别只采集到被导入文件的报告", () => {
    const files = globSync(["packages/{core,llm,shared}/src/**/*.ts", "apps/api/src/**/*.ts"]).filter(
      (file) => !file.endsWith(".d.ts")
    );
    const records = Object.fromEntries(files.map((file) => [resolve(file), row(0, 1)]));
    const input = { total: row(0, files.length), ...records };
    expect(summarize(input)).toContain(`0/${files.length} (0.00%)`);
    expect(() => summarize({ ...input, total: row(1, files.length) })).toThrow("汇总数字");
    const omitted = resolve("packages/core/src/repositories/pg/eventstore-repository.ts");
    const incomplete = Object.fromEntries(Object.entries(records).filter(([path]) => path !== omitted));
    expect(() => summarize({ total: row(0, files.length - 1), ...incomplete })).toThrow("缺少源码");
  });
});
