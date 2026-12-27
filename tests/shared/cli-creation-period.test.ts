/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：创作授权只接受明确周期，延长按绝对时刻比较。
 */
import { expect, it } from "vitest";
import { CliGrantPeriodSchema, CliGrantExtendSchema } from "@narrative-maestro/shared";

const until = "2030-01-02T08:00:00+08:00";
it("周期严格二选一，不从空对象推断新版默认值", () => {
  for (const hours of [2, 8, 24]) expect(CliGrantPeriodSchema.parse({ hours })).toEqual({ hours });
  expect(CliGrantPeriodSchema.parse({ until })).toEqual({ until });
  for (const bad of [{}, { hours: 1 }, { hours: "8" }, { hours: 8, until }, { until: until.slice(0, 19) }])
    expect(CliGrantPeriodSchema.safeParse(bad).success).toBe(false);
});

it("换时区表示同一时刻不算延长", () => {
  const extend = (expires_at: string) =>
    CliGrantExtendSchema.safeParse({ expected_expires_at: until, expires_at }).success;
  expect(extend("2030-01-02T00:00:00Z")).toBe(false);
  expect(extend("2030-01-02T00:00:01Z")).toBe(true);
});
