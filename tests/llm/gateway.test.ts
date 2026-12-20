/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 M1 Gateway 的流式计量、retry 输出门禁、observer detach 与 resolver memoize。
 */

import { describe, expect, it } from "vitest";

import type { MeteringContext } from "@narrative-maestro/llm";
import { LlmGateway, LlmGatewayError, LlmProviderError, MockLlmProvider } from "@narrative-maestro/llm";
import type {
  LlmGatewayDeps,
  LlmGatewayRequest,
  LlmGatewayStreamEvent,
  LlmProvider,
  MeteredLlmCallDeps
} from "@narrative-maestro/llm";

import {
  IDS,
  makeUsageTestStore,
  meteringDeps,
  providerResult,
  type UsageTestStore
} from "./test-helpers.ts";

const METER_CTX: MeteringContext = {
  tenantId: IDS.tenant,
  userId: IDS.user,
  projectId: IDS.project,
  chapterId: null
};

const REQUEST: LlmGatewayRequest = {
  taskId: IDS.task,
  taskKind: "writer_chapter_draft",
  messages: [{ role: "user", content: "写第一章" }],
  inputTokensEstimate: 100,
  maxOutputTokens: 2_000,
  traceId: IDS.trace
};

function withoutProvider(deps: Readonly<MeteredLlmCallDeps>): Omit<MeteredLlmCallDeps, "provider"> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 排除 provider 以构造计量参数。
  const { provider: ignoredProvider, ...metering } = deps;
  return metering;
}

function makeGateway(
  provider: LlmProvider,
  store: Readonly<UsageTestStore>,
  overrides: Partial<Omit<LlmGatewayDeps, "providers" | "resolveRoute" | "metering">> & {
    readonly metering?: Partial<Omit<MeteredLlmCallDeps, "provider" | "withTenantTransaction">>;
  } = {}
): LlmGateway {
  const metering = withoutProvider(meteringDeps(provider, store, overrides.metering));
  return new LlmGateway({
    providers: new Map([[provider.providerId, provider]]),
    resolveRoute: () => ({
      providerId: provider.providerId,
      providerFamily: "mock",
      defaultModel: "mock-chat"
    }),
    contextWindowTokensByModel: { "mock-chat": 128_000 },
    metering,
    ...(overrides.createCallId === undefined ? {} : { createCallId: overrides.createCallId }),
    ...(overrides.sleep === undefined ? {} : { sleep: overrides.sleep }),
    ...(overrides.onObserverError === undefined ? {} : { onObserverError: overrides.onObserverError })
  });
}

describe("LlmGateway.planCall", () => {
  it("按 task/model 返回分离的输入预算、输出上限与 context window，且不触发 provider", () => {
    const store = makeUsageTestStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider("mock", (request) => {
      providerCalls += 1;
      return providerResult(request);
    });
    const gateway = makeGateway(provider, store);

    expect(gateway.planCall({ taskKind: "writer_chapter_draft" })).toEqual({
      model: "mock-chat",
      inputBudgetTokens: 100_000,
      maxOutputTokens: 16_000,
      contextWindowTokens: 128_000
    });
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
  });
});

describe("LlmGateway.callStream", () => {
  it.each(["director_planning", "writer_proposal"] as const)(
    "%s 首字前掉线且无未执行证明时不重发",
    async (taskKind) => {
      const store = makeUsageTestStore();
      let calls = 0;
      const gateway = makeGateway(
        new MockLlmProvider("mock", () => {
          calls += 1;
          throw new LlmProviderError("连接断开", { code: "llm.network_error", retryable: true });
        }),
        store,
        {
          sleep: () => Promise.resolve(),
          metering: {
            resolveChapterProjectId: () => Promise.resolve(IDS.project),
            pricing: { "mock-chat": { inputPerToken: 0, outputPerToken: 0 } }
          }
        }
      );
      const attempt = gateway
        .callStream(
          { ...METER_CTX, chapterId: IDS.chapter },
          { ...REQUEST, taskKind },
          { onEvent: () => undefined },
          {
            writingAttempt: {
              number: 1,
              reserve: () => Promise.resolve(),
              observe: () => Promise.resolve(),
              settle: () => Promise.resolve()
            }
          }
        )
        .catch((err: unknown) => err);
      const error = await attempt;
      expect(calls).toBe(1);
      expect(error).toMatchObject({ code: "llm.network_error", retryable: false });
      expect(store.events).toHaveLength(0);
    }
  );
  it("候选只有在物理尝试已登记时才能进入 provider", async () => {
    const store = makeUsageTestStore();
    let calls = 0;
    const provider = new MockLlmProvider("mock", (request) => {
      calls++;
      return providerResult(request);
    });
    const gateway = makeGateway(provider, store);
    await expect(
      gateway.callStream(METER_CTX, { ...REQUEST, taskKind: "writer_proposal" }, { onEvent: () => undefined })
    ).rejects.toBeInstanceOf(LlmGatewayError);
    expect(calls).toBe(0);
    expect(store.events).toHaveLength(0);
    expect(gateway.planCall({ taskKind: "writer_proposal" })).toEqual(
      gateway.planCall({ taskKind: "writer_chapter_draft" })
    );
  });
  it("输入估算 + 输出上限超过 context window 时在 provider 前返回 prompt_too_long", async () => {
    const store = makeUsageTestStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider("mock", (request) => {
      providerCalls += 1;
      return providerResult(request);
    });
    const gateway = makeGateway(provider, store);

    await expect(
      gateway.callStream(
        METER_CTX,
        { ...REQUEST, inputTokensEstimate: 127_000, maxOutputTokens: 2_000 },
        { onEvent: () => undefined }
      )
    ).rejects.toMatchObject({
      code: "llm.prompt_too_long",
      retryable: false,
      params: {
        input_tokens_estimate: 127_000,
        max_output_tokens: 2_000,
        context_window_tokens: 128_000
      }
    });
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
  });

  it("实时输出 delta，terminal usage 落账后才发 usage，并返回 usageEventId", async () => {
    const store = makeUsageTestStore();
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      (request) => ({
        deltas: [
          { type: "thinking", text: "思考", redacted: false },
          { type: "content", text: "第一段" },
          { type: "content", text: "第二段" }
        ],
        result: providerResult(request, { content: "第一段第二段" })
      })
    );
    const gateway = makeGateway(provider, store, { createCallId: () => IDS.call1 });
    const events: LlmGatewayStreamEvent[] = [];

    const result = await gateway.callStream(METER_CTX, REQUEST, {
      onEvent: (event) => {
        if (event.type === "usage") {
          expect(store.events).toHaveLength(1);
          expect(event.attempt.usageEventId).toBe(store.events[0]?.id);
        }
        events.push(event);
      }
    });

    expect(events.map((event) => event.type)).toEqual([
      "progress",
      "progress",
      "thinking",
      "content",
      "content",
      "usage"
    ]);
    expect(events[3]).toMatchObject({ type: "content", text: "第一段", contentOffset: 3 });
    expect(events[4]).toMatchObject({ type: "content", text: "第二段", contentOffset: 6 });
    expect(events[5]).toMatchObject({
      type: "usage",
      attempt: { callId: IDS.call1, attemptNo: 1, status: "succeeded" }
    });
    expect(store.events).toHaveLength(1);
    expect(result.usageEventIds).toEqual([store.events[0]?.id]);
    expect(result.finalAttempt.usageEventId).toBe(store.events[0]?.id);
    expect(result.content).toBe("第一段第二段");
  });

  it("大 delta 按 wire 上限切分且不拆开 UTF-16 surrogate pair", async () => {
    const store = makeUsageTestStore();
    const text = `${"a".repeat(7_999)}😀b`;
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      (request) => ({
        deltas: [{ type: "content", text }],
        result: providerResult(request, { content: text })
      })
    );
    const gateway = makeGateway(provider, store, { createCallId: () => IDS.call1 });
    const events: LlmGatewayStreamEvent[] = [];

    await gateway.callStream(METER_CTX, REQUEST, {
      onEvent: (event) => {
        events.push(event);
      }
    });

    const chunks = events.filter((event) => event.type === "content");
    expect(chunks.map((event) => event.text)).toEqual(["a".repeat(7_999), "😀b"]);
    expect(chunks.map((event) => event.contentOffset)).toEqual([7_999, text.length]);
    expect(chunks.every((event) => event.text.length <= 8_000)).toBe(true);
    expect(chunks.map((event) => event.text).join("")).toBe(text);
  });

  it("输出前 network error 只 retry 一次，且章节归因/用户时区 resolver 在 request 内各查一次", async () => {
    const store = makeUsageTestStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      (request) => {
        providerCalls += 1;
        if (providerCalls === 1) {
          throw new LlmProviderError("network down", {
            code: "llm.network_error",
            retryable: true
          });
        }
        return {
          deltas: [{ type: "content", text: "重试成功" }],
          result: providerResult(request, { content: "重试成功" })
        };
      }
    );
    let chapterResolverCalls = 0;
    let timezoneResolverCalls = 0;
    const sleeps: number[] = [];
    const callIds = [IDS.call1, IDS.call2] as const;
    let callIdIndex = 0;
    const gateway = makeGateway(provider, store, {
      createCallId: () => {
        const id = callIds[callIdIndex];
        callIdIndex += 1;
        if (id === undefined) throw new Error("unexpected extra attempt");
        return id;
      },
      sleep: (milliseconds) => {
        sleeps.push(milliseconds);
        return Promise.resolve();
      },
      metering: {
        resolveChapterProjectId: (_ctx, chapterId) => {
          chapterResolverCalls += 1;
          return Promise.resolve(chapterId === IDS.chapter ? IDS.project : null);
        },
        resolveUserTimezone: () => {
          timezoneResolverCalls += 1;
          return Promise.resolve("Asia/Shanghai");
        }
      }
    });
    const ctx: MeteringContext = { ...METER_CTX, chapterId: IDS.chapter };
    const events: LlmGatewayStreamEvent[] = [];

    const result = await gateway.callStream(ctx, REQUEST, {
      onEvent: (event) => {
        events.push(event);
      }
    });

    expect(providerCalls).toBe(2);
    expect(sleeps).toEqual([1_000]);
    expect(chapterResolverCalls).toBe(1);
    expect(timezoneResolverCalls).toBe(1);
    expect(store.events).toHaveLength(1);
    expect(result.attempts).toMatchObject([
      { callId: IDS.call1, outcome: "retriable_error", usageEventId: null },
      { callId: IDS.call2, outcome: "succeeded" }
    ]);
    expect(events.filter((event) => event.type === "usage")).toHaveLength(1);
  });

  it("Retry-After 超过 M1 等待上限时不透明 retry", async () => {
    const store = makeUsageTestStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      () => {
        providerCalls += 1;
        throw new LlmProviderError("slow down", {
          code: "llm.rate_limited",
          retryable: true,
          retryAfterMs: 5_001
        });
      }
    );
    const sleeps: number[] = [];
    const gateway = makeGateway(provider, store, {
      createCallId: () => IDS.call1,
      sleep: (milliseconds) => {
        sleeps.push(milliseconds);
        return Promise.resolve();
      }
    });

    await expect(gateway.callStream(METER_CTX, REQUEST, { onEvent: () => undefined })).rejects.toMatchObject({
      code: "llm.rate_limited",
      retryable: true,
      attempts: [{ outcome: "failed" }]
    });
    expect(providerCalls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(store.events).toHaveLength(0);
  });

  it("provider delta 与终态 content 不一致时在落账前 fail closed", async () => {
    const store = makeUsageTestStore();
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      (request) => ({
        deltas: [{ type: "content", text: "客户端看到的正文" }],
        result: providerResult(request, { content: "终态里的另一份正文" })
      })
    );
    const gateway = makeGateway(provider, store, { createCallId: () => IDS.call1 });

    await expect(gateway.callStream(METER_CTX, REQUEST, { onEvent: () => undefined })).rejects.toMatchObject({
      code: "llm.provider_protocol_error",
      retryable: false,
      attempts: [{ outcome: "partial_failed", usageEventId: null }]
    });
    expect(store.events).toHaveLength(0);
  });

  it("执行层 signal 中止时，即使 adapter 抛通用 AbortError 也稳定映射 cancelled", async () => {
    const store = makeUsageTestStore();
    const execution = new AbortController();
    const provider: LlmProvider = {
      providerId: "mock",
      call: () => Promise.reject(new Error("unused")),
      callStream: (_request, _observer, options) => {
        execution.abort(new Error("task shutdown"));
        options?.signal?.throwIfAborted();
        return Promise.reject(new Error("unreachable"));
      }
    };
    const gateway = makeGateway(provider, store, { createCallId: () => IDS.call1 });

    await expect(
      gateway.callStream(
        METER_CTX,
        REQUEST,
        { onEvent: () => undefined },
        { executionSignal: execution.signal }
      )
    ).rejects.toMatchObject({
      code: "llm.cancelled",
      retryable: false,
      attempts: [{ outcome: "failed", errorCode: "llm.cancelled" }]
    });
    expect(store.events).toHaveLength(0);
  });

  it("已有 content 后网络断流不得透明 retry，防止两份开头拼接", async () => {
    const store = makeUsageTestStore();
    let providerCalls = 0;
    const provider: LlmProvider = {
      providerId: "mock",
      call: () => Promise.reject(new Error("unused")),
      callStream: async (_request, observer) => {
        providerCalls += 1;
        await observer.onDelta({ type: "content", text: "已经输出的开头" });
        throw new LlmProviderError("stream reset", {
          code: "llm.network_error",
          retryable: true
        });
      }
    };
    const gateway = makeGateway(provider, store, { createCallId: () => IDS.call1 });
    const events: LlmGatewayStreamEvent[] = [];

    const outcome = gateway.callStream(METER_CTX, REQUEST, {
      onEvent: (event) => {
        events.push(event);
      }
    });
    await expect(outcome).rejects.toMatchObject({
      code: "llm.network_error",
      retryable: true,
      attempts: [{ outcome: "partial_failed" }]
    });
    expect(providerCalls).toBe(1);
    expect(events.filter((event) => event.type === "content")).toHaveLength(1);
    expect(events.filter((event) => event.type === "usage")).toHaveLength(0);
    expect(store.events).toHaveLength(0);
  });

  it("失败 attempt 有准确 usage 时先落账并发 usage，再 retry 成功", async () => {
    const store = makeUsageTestStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      (request) => {
        providerCalls += 1;
        if (providerCalls === 1) {
          return {
            deltas: [],
            result: providerResult(request, {
              content: "",
              status: "failed",
              finishReason: "error",
              errorCode: "llm.network_error"
            })
          };
        }
        return {
          deltas: [{ type: "content", text: "成功正文" }],
          result: providerResult(request, { content: "成功正文" })
        };
      }
    );
    const ids = [IDS.call1, IDS.call2] as const;
    let index = 0;
    const gateway = makeGateway(provider, store, {
      createCallId: () => {
        const id = ids[index];
        index += 1;
        if (id === undefined) throw new Error("unexpected extra attempt");
        return id;
      },
      sleep: () => Promise.resolve()
    });
    const events: LlmGatewayStreamEvent[] = [];

    const result = await gateway.callStream(METER_CTX, REQUEST, {
      onEvent: (event) => {
        events.push(event);
      }
    });

    expect(store.events).toHaveLength(2);
    expect(store.events.map((event) => event.status)).toEqual(["failed", "succeeded"]);
    expect(events.filter((event) => event.type === "usage")).toHaveLength(2);
    expect(result.usageEventIds).toEqual(store.events.map((event) => event.id));
  });

  it("重试最终失败时保留并返回前序已落账的全部 usage_event_ids", async () => {
    const store = makeUsageTestStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      (request) => {
        providerCalls += 1;
        if (providerCalls === 1) {
          return {
            deltas: [],
            result: providerResult(request, {
              content: "",
              status: "failed",
              finishReason: "error",
              errorCode: "llm.network_error"
            })
          };
        }
        throw new LlmProviderError("second attempt reset", {
          code: "llm.network_error",
          retryable: true
        });
      }
    );
    const ids = [IDS.call1, IDS.call2] as const;
    let index = 0;
    const gateway = makeGateway(provider, store, {
      createCallId: () => {
        const id = ids[index];
        index += 1;
        if (id === undefined) throw new Error("unexpected extra attempt");
        return id;
      },
      sleep: () => Promise.resolve()
    });
    const events: LlmGatewayStreamEvent[] = [];

    const outcome = gateway.callStream(METER_CTX, REQUEST, {
      onEvent: (event) => {
        events.push(event);
      }
    });

    const error = await outcome.then(
      () => {
        throw new Error("expected Gateway failure");
      },
      (reason: unknown) => reason
    );
    expect(store.events).toHaveLength(1);
    const usageEvent = store.events[0];
    if (usageEvent === undefined) throw new Error("expected metered first attempt");
    expect(error).toMatchObject({
      code: "llm.network_error",
      attempts: [
        { callId: IDS.call1, outcome: "retriable_error", usageEventId: usageEvent.id },
        { callId: IDS.call2, outcome: "failed", usageEventId: null }
      ],
      usageEventIds: [usageEvent.id]
    });
    expect(providerCalls).toBe(2);
    expect(events.filter((event) => event.type === "usage")).toHaveLength(1);
  });

  it("observer 抛错只 detach 下游，provider、计量和 completion 继续完成", async () => {
    const store = makeUsageTestStore();
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      (request) => ({
        deltas: [{ type: "content", text: "后台继续生成" }],
        result: providerResult(request, { content: "后台继续生成" })
      })
    );
    let observerCalls = 0;
    let observerErrors = 0;
    const gateway = makeGateway(provider, store, {
      createCallId: () => IDS.call1,
      onObserverError: () => {
        observerErrors += 1;
      }
    });

    const result = await gateway.callStream(METER_CTX, REQUEST, {
      onEvent: () => {
        observerCalls += 1;
        throw new Error("client disconnected");
      }
    });

    expect(observerCalls).toBe(1);
    expect(observerErrors).toBe(1);
    expect(result.content).toBe("后台继续生成");
    expect(store.events).toHaveLength(1);
  });

  it("provider 已输出但 ledger 写失败 → metering_write_failed，绝不发送 usage", async () => {
    const store = makeUsageTestStore({ failAppend: true });
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      (request) => ({
        deltas: [{ type: "content", text: "已经生成" }],
        result: providerResult(request, { content: "已经生成" })
      })
    );
    const gateway = makeGateway(provider, store, { createCallId: () => IDS.call1 });
    const events: LlmGatewayStreamEvent[] = [];

    const outcome = gateway.callStream(METER_CTX, REQUEST, {
      onEvent: (event) => {
        events.push(event);
      }
    });
    await expect(outcome).rejects.toBeInstanceOf(LlmGatewayError);
    await expect(outcome).rejects.toMatchObject({ code: "llm.metering_write_failed" });
    expect(events.filter((event) => event.type === "content")).toHaveLength(1);
    expect(events.filter((event) => event.type === "usage")).toHaveLength(0);
    expect(store.events).toHaveLength(0);
  });
});
