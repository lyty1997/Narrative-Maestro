/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对冻结样例的北京时段、互斥用量及十进制一次舍入。
 */
import { it, expect, vi } from "vitest";
import { IDS, makeUsageTestStore } from "./test-helpers.ts";
import {
  createLlmGateway,
  resolveFlashPricing,
  computeCostMicrounits,
  type FlashTariff
} from "@narrative-maestro/llm";

const tariff: FlashTariff = {
  version: "2026-12-16",
  calendar: { "2026-12-16": "regular", "2026-12-17": "holiday", "2026-12-19": "regular" },
  peak: { inputPerToken: 2, cacheHitPerToken: 0.04, outputPerToken: 8 },
  standard: { inputPerToken: 1, cacheHitPerToken: 0.02, outputPerToken: 4 }
};
const hits = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 1_000_000, cacheCreationTokens: 0 };
it.each([
  ["08:59:59", 20000],
  ["09:00:00", 40000],
  ["11:59:59", 40000],
  ["12:00:00", 20000],
  ["14:00:00", 40000],
  ["18:00:00", 20000]
] as const)("北京 %s 百万命中为 %i 微元", (time, want) => {
  for (const model of ["deepseek-v4-flash", "deepseek-flash"]) {
    const price = resolveFlashPricing(model, new Date("2026-12-16T" + time + "+08:00"), tariff);
    expect(computeCostMicrounits(hits, price, 1)).toBe(want);
  }
});
it("节假日与周末使用平价，未知模型、日期和缺项拒绝", () => {
  const when = new Date("2026-12-16T01:01:00Z");
  for (const day of [17, 19])
    expect(
      resolveFlashPricing("deepseek-flash", new Date("2026-12-" + String(day) + "T01:01:00Z"), tariff).band
    ).toBe("standard");
  expect(() => resolveFlashPricing("deepseek-pro", when, tariff)).toThrow();
  expect(() => resolveFlashPricing("deepseek-flash", when, { ...tariff, calendar: {} })).toThrow();
  expect(() =>
    resolveFlashPricing("deepseek-flash", when, { ...tariff, peak: { ...tariff.peak, cacheHitPerToken: 0 } })
  ).toThrow();
  expect(() => resolveFlashPricing("deepseek-flash", when)).toThrow();
});
it("输入 7 只算 5 未命中和 2 命中，合计乘倍率只舍入一次", () => {
  expect(
    computeCostMicrounits({ ...hits, inputTokens: 5, cacheHitTokens: 2, outputTokens: 11 }, tariff.peak, 1.25)
  ).toBe(123);
  expect(
    computeCostMicrounits({ ...hits, cacheHitTokens: 50 }, { ...tariff.standard, cacheHitPerToken: 0.29 }, 1)
  ).toBe(15);
  expect(
    computeCostMicrounits(
      { ...hits, cacheHitTokens: 3_000_000 },
      { ...tariff.standard, cacheHitPerToken: 1e-7 },
      2
    )
  ).toBe(1);
});
it("旧占位价或没有持久尝试仓库时，适配器不发请求", async () => {
  const send = vi.fn(() => Promise.reject(new Error("不应派发")));
  const model = "deepseek-flash";
  const store = makeUsageTestStore();
  for (const withTariff of [false, true]) {
    const gateway = createLlmGateway({
      config: { defaultModel: model, deepseek: { apiKey: "fixture-only", fetchImpl: send } },
      metering: {
        pricing: { [model]: { inputPerToken: 1, outputPerToken: 2 } },
        ...(withTariff ? { flashTariff: tariff } : {}),
        currency: "CNY",
        withTenantTransaction: store.withTenantTransaction,
        providerCostMultiplier: () => 1,
        clock: { now: () => new Date("2026-12-16T02:00:00Z") }
      }
    });
    await expect(
      gateway.callStream(
        { tenantId: IDS.tenant, userId: IDS.user, projectId: IDS.project, chapterId: null },
        {
          taskId: IDS.task,
          traceId: IDS.trace,
          taskKind: "writer_chapter_draft",
          inputTokensEstimate: 8,
          maxOutputTokens: 8,
          messages: [{ role: "user", content: "回放" }]
        },
        { onEvent: () => undefined }
      )
    ).rejects.toMatchObject({
      code: withTariff ? "llm.metering_write_failed" : "llm.provider_error",
      retryable: false
    });
  }
  expect(send).not.toHaveBeenCalled();
  expect(store.events).toHaveLength(0);
});
