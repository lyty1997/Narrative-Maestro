/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用回环 HTTP 对照本地推理的请求、流终态、用量与失败隔离。
 */
import { createServer, type ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import {
  createLlmGateway,
  loadLlmConfigFromEnv,
  LocalLlmProvider,
  MockLlmProvider,
  type LlmProviderRequest
} from "@narrative-maestro/llm";
import { IDS, makeUsageTestStore, providerResult } from "./test-helpers.ts";

const model = "qwen4-35b-a3b";
const env = {
  LLM_PROVIDER: "local",
  LOCAL_LLM_BASE_URL: "http://127.0.0.1:18081/v1",
  LLM_DEFAULT_MODEL: model,
  LOCAL_LLM_CONTEXT_TOKENS: "131072",
  DEEPSEEK_API_KEY: "unused-test-key"
};
const request: LlmProviderRequest = {
  model,
  callId: IDS.call1,
  taskId: IDS.task,
  taskKind: "writer_chapter_draft",
  messages: [{ role: "user", content: "试写灯塔" }],
  maxOutputTokens: 300
};
const ctx = { tenantId: IDS.tenant, userId: IDS.user, projectId: IDS.project, chapterId: null };
const input = {
  taskId: IDS.task,
  taskKind: request.taskKind,
  messages: request.messages,
  maxOutputTokens: 300,
  inputTokensEstimate: 100,
  traceId: IDS.trace
};
const observer = { onEvent: () => undefined };
function setup(baseUrl = env.LOCAL_LLM_BASE_URL, size = 131072) {
  const store = makeUsageTestStore();
  const config = loadLlmConfigFromEnv({
    ...env,
    LOCAL_LLM_BASE_URL: baseUrl,
    LOCAL_LLM_CONTEXT_TOKENS: String(size)
  });
  const metering = {
    withTenantTransaction: store.withTenantTransaction,
    resolveChapterProjectId: () => Promise.resolve(IDS.project),
    pricing: { [model]: { inputPerToken: 0, outputPerToken: 0 } },
    providerCostMultiplier: () => 1,
    clock: { now: () => new Date("2026-07-26T12:00:00.000Z") },
    currency: "CNY" as const
  };
  const options = { config, metering };
  return {
    options,
    store,
    gateway: createLlmGateway(options),
    provider: new LocalLlmProvider({ model, baseUrl, contextTokens: size })
  };
}
const usage = {
  prompt_tokens: 10,
  completion_tokens: 4,
  total_tokens: 14,
  prompt_tokens_details: { cached_tokens: 3 }
};
const frame = (choices: unknown[], extra: Record<string, unknown> = {}) =>
  "data: " + JSON.stringify({ id: "local-sample", model, choices, ...extra }) + "\n\n";
const textChunk = { index: 0, delta: { reasoning_content: "不公开", content: "灯塔" }, finish_reason: null };
const stop = { index: 0, delta: {}, finish_reason: "stop" };
const start = frame([textChunk]);
const finish = frame([stop]);
const endUsage = frame([], { usage });
const done = "data: [DONE]\n\n";
interface Recorded {
  url: string | undefined;
  authorization: string | undefined;
  cookie: string | undefined;
  body: unknown;
}
async function listen(reply: (response: ServerResponse) => void) {
  const calls: Recorded[] = [];
  const server = createServer((req, res) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      data += chunk;
    });
    req.on("end", () => {
      calls.push({
        url: req.url,
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
        body: JSON.parse(data) as unknown
      });
      res.setHeader("content-type", "text/event-stream");
      reply(res);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("缺少回环端口");
  const url = "http://127.0.0.1:" + String(address.port) + "/v1";
  return {
    url,
    calls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  };
}
describe("本机渠道的选择和预算", () => {
  it("仅显式选用，排除云端密钥、模拟渠道和第二个默认模型", () => {
    const { options } = setup();
    expect(options.config).toEqual({
      deepseek: null,
      defaultModel: model,
      local: { model, baseUrl: env.LOCAL_LLM_BASE_URL, contextTokens: 131072 }
    });
    expect(loadLlmConfigFromEnv({ LLM_DEFAULT_MODEL: model }).local).toBeUndefined();
    expect(loadLlmConfigFromEnv({ ...env, LLM_PROVIDER: "mock" }).deepseek).toBeNull();
    expect(() =>
      createLlmGateway({ ...options, mockProvider: new MockLlmProvider("mock", (r) => providerResult(r)) })
    ).toThrow();
    expect(() =>
      createLlmGateway({ ...options, config: { ...options.config, defaultModel: "other" } })
    ).toThrow();
    expect(() =>
      createLlmGateway({
        ...options,
        config: { ...options.config, deepseek: loadLlmConfigFromEnv({ DEEPSEEK_API_KEY: "unused" }).deepseek }
      })
    ).toThrow();
  });
  it.each([
    "localhost:80",
    "127.1:80",
    "127.0.0.1",
    "0.0.0.0:80",
    "127.0.0.1:65536",
    "127.0.0.1:0",
    "user@127.0.0.1:80",
    "127.0.0.1:80/..",
    "127.0.0.1:80?",
    "127.0.0.1:80#"
  ])("拒绝非规范端点 %s", (host) => {
    expect(() => loadLlmConfigFromEnv({ ...env, LOCAL_LLM_BASE_URL: "http://" + host + "/v1" })).toThrow();
  });
  it.each([
    { LLM_PROVIDER: "llama" },
    { LOCAL_LLM_BASE_URL: undefined },
    { LLM_DEFAULT_MODEL: undefined },
    { LOCAL_LLM_CONTEXT_TOKENS: undefined },
    { LOCAL_LLM_CONTEXT_TOKENS: "8192" },
    { LOCAL_LLM_CONTEXT_TOKENS: "1048577" }
  ])("缺配置或容量非法直接失败 %o", (diff) => {
    expect(() => loadLlmConfigFromEnv({ ...env, ...diff })).toThrow();
  });
  it.each([
    [32768, 24576, 4096],
    [131072, 100000, 16000],
    [262144, 100000, 16000],
    [1048576, 100000, 16000]
  ] as const)("窗口 %i 按需取材", (size, budget, max) => {
    const { gateway } = setup(undefined, size);
    expect(gateway.planCall({ taskKind: request.taskKind })).toEqual({
      model,
      contextWindowTokens: size,
      inputBudgetTokens: budget,
      maxOutputTokens: max
    });
  });
});
describe("真实回环连接", () => {
  it.each(["同帧", "分帧"])("本机零输出计数核对片段且不泄露思考 %s", async (mode) => {
    const zero = { ...usage, completion_tokens: 0, total_tokens: usage.prompt_tokens };
    const tail = mode === "同帧" ? frame([stop], { usage: zero }) : finish + frame([], { usage: zero });
    const deltas = [{ content: "雾" }, { reasoning_content: "不公开" }, { content: "" }];
    const host = await listen((res) => {
      res.end(frame([{ index: 0, delta: deltas.shift(), finish_reason: null }]) + tail + done);
    });
    try {
      const { gateway, store } = setup(host.url);
      const events: unknown[] = [];
      const run = () =>
        gateway.callStream(ctx, input, {
          onEvent(event) {
            events.push(event);
          }
        });
      for (let i = 0; i < 2; i++)
        await expect(run()).rejects.toMatchObject({ code: "llm.provider_protocol_error", retryable: false });
      expect(JSON.stringify(events)).not.toContain("不公开");
      expect(store.events).toHaveLength(0);
      expect(store.buckets.size).toBe(0);
      await expect(run()).rejects.toMatchObject({ code: "llm.empty_response" });
      expect(host.calls).toHaveLength(3);
      expect(store.events).toMatchObject([{ status: "failed", inputTokens: 7, outputTokens: 0 }]);
      expect(store.buckets.size).toBe(2);
    } finally {
      await host.close();
    }
  });
  it("本机核对输出上限并忽略其他渠道的专有用量明细", async () => {
    const counts = {
      ...usage,
      completion_tokens_details: { safety_tokens: "本机扩展", reasoning_tokens: 0 }
    };
    const host = await listen((res) => res.end(start + finish + frame([], { usage: counts }) + done));
    try {
      const { gateway, store } = setup(host.url);
      const call = (maxOutputTokens: number) =>
        gateway.callStream(ctx, { ...input, maxOutputTokens }, observer);
      await expect(call(usage.completion_tokens - 1)).rejects.toMatchObject({
        code: "llm.provider_protocol_error",
        retryable: false
      });
      expect(store.events).toHaveLength(0);
      expect(store.buckets.size).toBe(0);
      await expect(call(usage.completion_tokens)).resolves.toMatchObject({
        finalAttempt: { usage: { outputTokens: 4 } }
      });
      expect(host.calls).toHaveLength(2);
      expect(store.events).toHaveLength(1);
      expect(store.buckets.size).toBe(2);
    } finally {
      await host.close();
    }
  });
  it("按任务设置结构化输出，忽略思考字段，用量与结束选择同帧或分帧均只记一次", async () => {
    let sent = 0;
    const host = await listen((res) =>
      res.end(start + (sent++ === 0 ? frame([stop], { usage }) : finish + endUsage) + done)
    );
    try {
      const { provider, gateway, store } = setup(host.url);
      const deltas: unknown[] = [];
      const result = await provider.callStream(request, {
        onDelta: (delta) => {
          deltas.push(delta);
        }
      });
      expect(deltas).toEqual([{ type: "content", text: "灯塔" }]);
      expect(result).toMatchObject({
        content: "灯塔",
        contextCapacity: { limit: 131072, used: 14 },
        usage: { inputTokens: 7, cacheHitTokens: 3, outputTokens: 4 }
      });
      await provider.call({ ...request, taskKind: "chapter_review" });
      await provider.call({ ...request, taskKind: "director_planning" });
      await gateway.callStream(ctx, input, observer);
      await provider.call({ ...request, taskKind: "graphbuilder_extract" });
      expect(host.calls).toHaveLength(5);
      expect(host.calls[4]?.body).toMatchObject({ response_format: { type: "json_object" }, temperature: 0 });
      for (const call of host.calls) {
        expect(call).toMatchObject({
          url: "/v1/chat/completions",
          authorization: undefined,
          cookie: undefined,
          body: {
            model,
            messages: request.messages,
            stream: true,
            stream_options: { include_usage: true },
            max_tokens: 300,
            chat_template_kwargs: { enable_thinking: false }
          }
        });
        expect(JSON.stringify(call.body)).not.toContain(env.DEEPSEEK_API_KEY);
      }
      expect(host.calls[0]?.body).not.toHaveProperty("response_format");
      expect(host.calls[1]?.body).toMatchObject({
        response_format: {
          type: "json_schema",
          json_schema: {
            strict: true,
            schema: { required: ["conclusion", "overall_recommendation", "issues"] }
          }
        }
      });
      expect(host.calls[2]?.body).toMatchObject({ response_format: { type: "json_object" } });
      expect(store.events).toHaveLength(1);
      expect(store.events[0]).toMatchObject({
        provider: "local_openai",
        modelUsed: model,
        status: "succeeded",
        inputTokens: 7,
        cacheHitTokens: 3,
        outputTokens: 4,
        costMicrounits: 0
      });
    } finally {
      await host.close();
    }
  });
  it.each([
    ["模型变更", frame([textChunk], { model: "other" }) + finish + endUsage + done, "llm.model_mismatch"],
    ["标识变化", start + frame([stop], { usage, id: "other" }) + done],
    ["提前用量", start + endUsage + finish + done],
    ["重复结束", start + finish + finish + endUsage + done],
    ["缺少用量", start + finish + done],
    ["重复用量", start + finish + endUsage + endUsage + done],
    [
      "重复计数",
      start +
        finish +
        endUsage.replace('"cached_tokens":3', '"cached_tokens":9,"\\u0063ached_tokens":3') +
        done
    ],
    ["缺少结束符", start + finish + endUsage],
    ["重复结束符", start + finish + endUsage + done + done],
    [
      "缓存超过输入",
      start + frame([stop], { usage: { ...usage, prompt_tokens_details: { cached_tokens: 11 } } }) + done
    ],
    ["总量错误", start + frame([stop], { usage: { ...usage, total_tokens: 15 } }) + done],
    ["数据无效", "data: private-data\n\n"]
  ] as const)("拒绝%s", async (_label, data, error?: string) => {
    const host = await listen((res) => res.end(data));
    try {
      await expect(setup(host.url).provider.call(request)).rejects.toMatchObject({
        code: error ?? "llm.provider_protocol_error"
      });
      expect(host.calls).toHaveLength(1);
    } finally {
      await host.close();
    }
  });
  it("已知用量的截断结尾按部分失败记账，不将半章交作完整正文", async () => {
    const host = await listen((res) =>
      res.end(start + frame([{ ...stop, finish_reason: "length" }], { usage }) + done)
    );
    try {
      const { gateway, store } = setup(host.url);
      await expect(gateway.callStream(ctx, input, observer)).rejects.toMatchObject({
        code: "llm.output_truncated"
      });
      expect(host.calls).toHaveLength(1);
      expect(store.events).toHaveLength(1);
      expect(store.events[0]).toMatchObject({
        status: "partial_failed",
        outputTokens: 4,
        costMicrounits: 0
      });
    } finally {
      await host.close();
    }
  });
  it("首帧后静默触发本机超时，不返回成功结果", async () => {
    const host = await listen((res) => {
      res.write(start);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { provider } = setup(host.url);
      await expect(
        provider.callStream(request, {
          onDelta: () => {
            vi.advanceTimersByTime(600_000);
          }
        })
      ).rejects.toMatchObject({ code: "llm.provider_timeout" });
      expect(host.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await host.close();
    }
  });
  it("禁止重定向，服务关闭后不降级", async () => {
    const host = await listen((res) => {
      res.writeHead(307, { location: "/to-other-service" });
      res.end();
    });
    const { gateway } = setup(host.url);
    try {
      await expect(gateway.callStream(ctx, input, observer)).rejects.toMatchObject({
        code: "llm.provider_error"
      });
      expect(host.calls).toHaveLength(1);
    } finally {
      await host.close();
    }
    await expect(gateway.callStream(ctx, input, observer)).rejects.toMatchObject({
      code: "llm.network_error"
    });
  });
  it("超预算或更换模型，在传输和计量之前拒绝", async () => {
    const host = await listen((res) => res.end());
    try {
      const { gateway, provider, store } = setup(host.url, 32768);
      for (const override of [{ inputTokensEstimate: 24577 }, { maxOutputTokens: 4097 }]) {
        await expect(gateway.callStream(ctx, { ...input, ...override }, observer)).rejects.toMatchObject({
          code: "llm.budget_exceeded"
        });
      }
      await expect(provider.call({ ...request, model: "other" })).rejects.toMatchObject({
        code: "llm.provider_unsupported"
      });
      expect(host.calls).toHaveLength(0);
      expect(store.events).toHaveLength(0);
    } finally {
      await host.close();
    }
  });
  it("流中取消，丢失终态不自动重发或伪造成功", async () => {
    const cancel = new AbortController();
    const host = await listen((res) => {
      res.write(start);
      if (host.calls.length === 2) setImmediate(() => res.destroy());
    });
    try {
      const { provider, gateway, store } = setup(host.url);
      await expect(
        provider.callStream(
          request,
          {
            onDelta: () => {
              cancel.abort();
            }
          },
          { signal: cancel.signal }
        )
      ).rejects.toMatchObject({ code: "llm.cancelled" });
      await expect(gateway.callStream(ctx, input, observer)).rejects.toMatchObject({
        code: "llm.network_error"
      });
      expect(host.calls).toHaveLength(2);
      expect(store.events.some((e) => e.status === "succeeded")).toBe(false);
    } finally {
      await host.close();
    }
  });
});

describe("本机候选只走已登记的零价尝试", () => {
  const book = { ...ctx, chapterId: IDS.chapter };
  const draft = { ...input, taskKind: "writer_proposal" as const };
  const guard = () => ({
    number: 1 as const,
    reserve: vi.fn(() => Promise.resolve()),
    observe: vi.fn(() => Promise.resolve()),
    settle: vi.fn(() => Promise.resolve())
  });
  it("先登记后生成，断流留待核，旧库拒绝时不发请求", async () => {
    let cut = false;
    const h = await listen((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(start + (cut ? "" : finish + endUsage + done));
    });
    try {
      const { gateway, store, options } = setup(h.url);
      const g = guard();
      const result = await gateway.callStream(book, draft, observer, { writingAttempt: g });
      expect(g.reserve).toHaveBeenCalledWith(
        expect.objectContaining({
          model,
          provider: "local_openai",
          maxInputTokens: 131072,
          callId: result.finalAttempt.callId
        })
      );
      expect(g.observe).toHaveBeenCalledTimes(1);
      expect(g.settle).toHaveBeenCalledTimes(1);
      expect(store.events).toMatchObject([{ inputTokens: 7, cacheHitTokens: 3, costMicrounits: 0 }]);
      cut = true;
      const broken = guard();
      await expect(gateway.callStream(book, draft, observer, { writingAttempt: broken })).rejects.toThrow();
      expect(broken.observe).toHaveBeenCalledOnce();
      expect(broken.settle).not.toHaveBeenCalled();
      const old = guard();
      old.reserve.mockRejectedValueOnce(new Error("旧版计价"));
      await expect(gateway.callStream(book, draft, observer, { writingAttempt: old })).rejects.toThrow();
      await expect(gateway.callStream(book, draft, observer)).rejects.toThrow();
      await expect(
        gateway.callStream(book, { ...draft, isByok: true }, observer, { writingAttempt: guard() })
      ).rejects.toThrow();
      const priced = createLlmGateway({
        ...options,
        metering: { ...options.metering, pricing: { [model]: { inputPerToken: 1, outputPerToken: 0 } } }
      });
      await expect(priced.callStream(book, draft, observer, { writingAttempt: guard() })).rejects.toThrow();
      const counterfeit = createLlmGateway({
        config: { deepseek: null, defaultModel: model },
        metering: options.metering,
        mockProvider: new MockLlmProvider("local_openai", (r) => providerResult(r))
      });
      const fake = guard();
      await expect(counterfeit.callStream(book, draft, observer, { writingAttempt: fake })).rejects.toThrow();
      expect(fake.reserve).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(2);
      expect(store.events).toHaveLength(1);
    } finally {
      await h.close();
    }
  });
});
