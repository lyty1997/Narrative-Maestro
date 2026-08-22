/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 LLM 环境配置对可选凭据、默认模型与 provider 容量表的装配契约。
 */

import { describe, expect, it } from "vitest";

import { DeepSeekProvider, LlmEnvSchema, loadLlmConfigFromEnv } from "@narrative-maestro/llm";
import type { LlmProviderRequest } from "@narrative-maestro/llm";

import { IDS } from "./test-helpers.ts";

describe("loadLlmConfigFromEnv", () => {
  it.each([undefined, "", "   "])("可选 DeepSeek key 为 %p 时不注册真实 provider", (apiKey) => {
    expect(LlmEnvSchema.parse({ DEEPSEEK_API_KEY: apiKey }).DEEPSEEK_API_KEY).toBeUndefined();
    expect(loadLlmConfigFromEnv({ DEEPSEEK_API_KEY: apiKey }).deepseek).toBeNull();
  });

  it("保留非空 key 并去掉边界空白", () => {
    expect(loadLlmConfigFromEnv({ DEEPSEEK_API_KEY: "  sk-test  " }).deepseek).toMatchObject({
      apiKey: "sk-test"
    });
  });

  it("把真实 wire 模型覆盖及其 M1 context limit 一并传给 DeepSeek provider", async () => {
    const config = loadLlmConfigFromEnv({
      DEEPSEEK_API_KEY: "sk-test",
      LLM_DEFAULT_MODEL: "deepseek-chat"
    });
    const deepseekConfig = config.deepseek;
    if (deepseekConfig === null) throw new Error("测试配置应注册 DeepSeek provider");

    expect(config.defaultModel).toBe("deepseek-chat");
    expect(deepseekConfig.contextLimits).toMatchObject({
      "deepseek-v4-flash": 1_000_000,
      "deepseek-chat": 1_000_000
    });

    let fetchCalled = false;
    const provider = new DeepSeekProvider({
      ...deepseekConfig,
      fetchImpl: () => {
        fetchCalled = true;
        return Promise.reject(new Error("offline test boundary"));
      }
    });
    const request: LlmProviderRequest = {
      callId: IDS.call1,
      taskId: IDS.task,
      taskKind: "writer_chapter_draft",
      model: config.defaultModel,
      messages: [{ role: "user", content: "写一段正文" }],
      maxOutputTokens: 200
    };

    await expect(provider.callStream(request, { onDelta: () => undefined })).rejects.toMatchObject({
      code: "llm.network_error"
    });
    expect(fetchCalled).toBe(true);
  });
});
