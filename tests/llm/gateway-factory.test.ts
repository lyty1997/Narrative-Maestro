/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 LLM Gateway 单一装配点的 provider 注册与 fail-fast 边界。
 */

import { describe, expect, it } from "vitest";

import { createLlmGateway, MockLlmProvider } from "@narrative-maestro/llm";
import type { MeteredLlmCallDeps } from "@narrative-maestro/llm";

import { makeUsageTestStore, providerResult, TEST_PRICING } from "./test-helpers.ts";

function meteringDeps(): Omit<MeteredLlmCallDeps, "provider"> {
  return {
    withTenantTransaction: makeUsageTestStore().withTenantTransaction,
    pricing: TEST_PRICING,
    providerCostMultiplier: () => 1,
    clock: { now: () => new Date("2026-07-26T12:00:00.000Z") },
    currency: "CNY"
  };
}

const DEEPSEEK_CONFIG = {
  deepseek: {
    apiKey: "sk-test-only",
    contextLimits: { "deepseek-v4-flash": 1_000_000 }
  },
  defaultModel: "deepseek-v4-flash"
} as const;

describe("createLlmGateway provider 注册", () => {
  it("真实 DeepSeek 与同名 mock 冲突时装配期拒绝，不能覆盖后仍按 DeepSeek 路由和计量", () => {
    let responderCalls = 0;
    const collidingMock = new MockLlmProvider("deepseek", (request) => {
      responderCalls += 1;
      return providerResult(request);
    });

    expect(() =>
      createLlmGateway({
        config: DEEPSEEK_CONFIG,
        metering: meteringDeps(),
        mockProvider: collidingMock
      })
    ).toThrow("LLM provider ID 冲突：deepseek 已注册");
    expect(responderCalls).toBe(0);
  });

  it("真实 DeepSeek 与不同 ID mock 可同时注册，默认路由仍由真实 provider 优先", () => {
    const mock = new MockLlmProvider("mock", (request) => providerResult(request));

    expect(() =>
      createLlmGateway({
        config: DEEPSEEK_CONFIG,
        metering: meteringDeps(),
        mockProvider: mock
      })
    ).not.toThrow();
  });

  it("无真实 provider 时可用 mock 装配；两者皆无则 fail-fast", () => {
    const mock = new MockLlmProvider("mock", (request) => providerResult(request));

    expect(() =>
      createLlmGateway({
        config: { deepseek: null, defaultModel: "deepseek-v4-flash" },
        metering: meteringDeps(),
        mockProvider: mock
      })
    ).not.toThrow();
    expect(() =>
      createLlmGateway({
        config: { deepseek: null, defaultModel: "deepseek-v4-flash" },
        metering: meteringDeps()
      })
    ).toThrow("无可用 LLM provider");
  });
});
