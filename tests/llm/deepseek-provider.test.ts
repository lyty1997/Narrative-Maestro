/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 DeepSeek 流式 adapter 的 SSE 解析、身份校验、usage 拆分与失败分类。
 */

import { describe, expect, it, vi } from "vitest";

import { DeepSeekProvider, LlmProviderError } from "@narrative-maestro/llm";
import type { LlmProviderRequest, LlmProviderStreamDelta } from "@narrative-maestro/llm";

import { IDS } from "./test-helpers.ts";

const encoder = new TextEncoder();

const REQUEST: LlmProviderRequest = {
  callId: IDS.call1,
  taskId: IDS.task,
  taskKind: "writer_chapter_draft",
  model: "deepseek-v4-flash",
  messages: [{ role: "user", content: "写一段正文" }],
  maxOutputTokens: 2_000
};

function sseResponse(frames: readonly string[], fragmentSize = Number.MAX_SAFE_INTEGER): Response {
  const source = frames.join("");
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < source.length; offset += fragmentSize) {
          controller.enqueue(encoder.encode(source.slice(offset, offset + fragmentSize)));
        }
        controller.close();
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } }
  );
}

function data(value: unknown): string {
  return `data: ${JSON.stringify(value)}\r\n\r\n`;
}

function chunk(options: {
  readonly id?: string;
  readonly model?: string;
  readonly content?: string | null;
  readonly reasoning?: string | null;
  readonly finishReason?: string | null;
  readonly usage?: unknown;
  readonly emptyChoices?: boolean;
}): unknown {
  return {
    id: options.id ?? "deepseek-request-1",
    model: options.model ?? "deepseek-v4-flash",
    choices:
      options.emptyChoices === true
        ? []
        : [
            {
              index: 0,
              delta: {
                content: options.content ?? null,
                reasoning_content: options.reasoning ?? null
              },
              finish_reason: options.finishReason ?? null
            }
          ],
    usage: options.usage ?? null
  };
}

const TERMINAL_USAGE = {
  completion_tokens: 30,
  prompt_tokens: 100,
  prompt_cache_hit_tokens: 40,
  prompt_cache_miss_tokens: 60,
  total_tokens: 130
} as const;

describe("DeepSeekProvider streaming", () => {
  it("解析碎片化 SSE，忽略 keepalive，并从 terminal usage 生成不相交 token 计量", async () => {
    let capturedInit: RequestInit | undefined;
    const response = sseResponse(
      [
        ": keep-alive\r\n\r\n",
        data(chunk({ reasoning: "先思考" })),
        data(chunk({ content: "第一段" })),
        data(chunk({ content: "第二段", finishReason: "stop" })),
        data(chunk({ emptyChoices: true, usage: TERMINAL_USAGE })),
        "data: [DONE]\r\n\r\n"
      ],
      7
    );
    const fetchImpl: typeof fetch = (_input, init) => {
      capturedInit = init;
      return Promise.resolve(response);
    };
    const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl });
    const deltas: LlmProviderStreamDelta[] = [];

    const result = await provider.callStream(REQUEST, {
      onDelta: (delta) => {
        deltas.push(delta);
      }
    });

    expect(deltas).toEqual([
      { type: "thinking", text: "先思考", redacted: false },
      { type: "content", text: "第一段" },
      { type: "content", text: "第二段" }
    ]);
    expect(result).toMatchObject({
      callId: IDS.call1,
      providerRequestId: "deepseek-request-1",
      model: "deepseek-v4-flash",
      content: "第一段第二段",
      status: "succeeded",
      finishReason: "stop",
      errorCode: null,
      usage: {
        inputTokens: 60,
        outputTokens: 30,
        cacheHitTokens: 40,
        cacheCreationTokens: 0
      }
    });
    expect(result.contextCapacity).toEqual({ used: 130, limit: 1_000_000, utilization: 0.00013 });

    const capturedBody = capturedInit?.body;
    expect(typeof capturedBody).toBe("string");
    if (typeof capturedBody !== "string") throw new Error("expected JSON string request body");
    const requestBody = JSON.parse(capturedBody) as Record<string, unknown>;
    expect(requestBody).toMatchObject({
      model: "deepseek-v4-flash",
      max_tokens: 2_000,
      stream: true,
      stream_options: { include_usage: true }
    });
  });

  it("成功 finish 但缺 terminal usage → provider_protocol_error，不伪造零流水结果", async () => {
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(
        sseResponse([data(chunk({ content: "正文", finishReason: "stop" })), "data: [DONE]\n\n"])
      );
    const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl });

    await expect(provider.callStream(REQUEST, { onDelta: () => undefined })).rejects.toMatchObject({
      name: "LlmProviderError",
      code: "llm.provider_protocol_error",
      retryable: false
    });
  });

  it("响应 model 与执行计划不符 → model_mismatch fail closed", async () => {
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(sseResponse([data(chunk({ model: "deepseek-v4-pro", content: "正文" }))]));
    const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl });

    await expect(provider.callStream(REQUEST, { onDelta: () => undefined })).rejects.toMatchObject({
      name: "LlmProviderError",
      code: "llm.model_mismatch",
      retryable: false,
      params: {
        model_expected: "deepseek-v4-flash",
        model_actual: "deepseek-v4-pro"
      }
    });
  });

  it("prompt_tokens 不等于 cache hit + miss → 协议失败，防止重复计费", async () => {
    const invalidUsage = { ...TERMINAL_USAGE, prompt_tokens: 101, total_tokens: 131 };
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(
        sseResponse([
          data(chunk({ content: "正文", finishReason: "stop" })),
          data(chunk({ emptyChoices: true, usage: invalidUsage })),
          "data: [DONE]\n\n"
        ])
      );
    const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl });

    await expect(provider.callStream(REQUEST, { onDelta: () => undefined })).rejects.toMatchObject({
      code: "llm.provider_protocol_error"
    });
  });

  it("正文已到达后底层 reader 中断 → network_error，并保留已观察到的 delta", async () => {
    const firstFrame = data(chunk({ content: "已收到的正文" }));
    let emitted = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!emitted) {
          emitted = true;
          controller.enqueue(encoder.encode(firstFrame));
          return;
        }
        controller.error(new Error("socket reset"));
      }
    });
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(
        new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } })
      );
    const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl });
    const deltas: LlmProviderStreamDelta[] = [];

    const outcome = provider.callStream(REQUEST, {
      onDelta: (delta) => {
        deltas.push(delta);
      }
    });

    await expect(outcome).rejects.toMatchObject({
      code: "llm.network_error",
      retryable: true
    });
    expect(deltas).toEqual([{ type: "content", text: "已收到的正文" }]);
  });

  it("terminal usage 后仍有业务 chunk → provider_protocol_error，拒绝欠计费内容", async () => {
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(
        sseResponse([
          data(chunk({ content: "已计量正文", finishReason: "stop" })),
          data(chunk({ emptyChoices: true, usage: TERMINAL_USAGE })),
          data(chunk({ content: "usage 后的额外正文" })),
          "data: [DONE]\n\n"
        ])
      );
    const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl });

    await expect(provider.callStream(REQUEST, { onDelta: () => undefined })).rejects.toMatchObject({
      code: "llm.provider_protocol_error",
      retryable: false
    });
  });

  it("成功读取后主动清理 provider timeout，不把定时器留到 deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl: typeof fetch = () =>
        Promise.resolve(
          sseResponse([
            data(chunk({ content: "正文", finishReason: "stop" })),
            data(chunk({ emptyChoices: true, usage: TERMINAL_USAGE })),
            "data: [DONE]\n\n"
          ])
        );
      const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl });

      await provider.callStream(REQUEST, { onDelta: () => undefined });

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("provider deadline 中止 fetch → provider_timeout，并清理内部定时器", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl: typeof fetch = (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal === null || signal === undefined) {
            reject(new Error("missing abort signal"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              reject(
                signal.reason instanceof Error
                  ? signal.reason
                  : new Error("fetch aborted", { cause: signal.reason })
              );
            },
            { once: true }
          );
        });
      const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl, timeoutMs: 50 });

      const outcome = provider.callStream(REQUEST, { onDelta: () => undefined });
      const rejection = expect(outcome).rejects.toMatchObject({
        code: "llm.provider_timeout",
        retryable: true
      });
      await vi.advanceTimersByTimeAsync(50);

      await rejection;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("429 提取 Retry-After 且不读取/泄漏 provider 错误正文", async () => {
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(
        new Response("upstream private error", {
          status: 429,
          headers: { "retry-after": "2" }
        })
      );
    const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl });

    const outcome = provider.callStream(REQUEST, { onDelta: () => undefined });
    await expect(outcome).rejects.toBeInstanceOf(LlmProviderError);
    await expect(outcome).rejects.toMatchObject({
      code: "llm.rate_limited",
      retryable: true,
      retryAfterMs: 2_000,
      params: { http_status: 429 }
    });
  });

  it("Retry-After 只接受 HTTP 十进制秒或日期，不把指数格式当等待时长", async () => {
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(
        new Response(null, {
          status: 429,
          headers: { "retry-after": "1e2" }
        })
      );
    const provider = new DeepSeekProvider({ apiKey: "test-key", fetchImpl });

    await expect(provider.callStream(REQUEST, { onDelta: () => undefined })).rejects.toMatchObject({
      code: "llm.rate_limited",
      retryAfterMs: null
    });
  });
});

describe("#417 终帧与证据", () => {
  const usage = {
    ...TERMINAL_USAGE,
    prompt_tokens: 7,
    prompt_cache_hit_tokens: 2,
    prompt_cache_miss_tokens: 5,
    completion_tokens: 11,
    total_tokens: 18
  };
  const done = "data: [DONE]\r\n\r\n";
  const head = Array.from("雾港来信写明潮汐时刻表", (content) => data(chunk({ content })));
  function replay(frames: string[]) {
    const provider = new DeepSeekProvider({
      apiKey: "fixture-only",
      fetchImpl: () => Promise.resolve(sseResponse([...frames, done], 13))
    });
    return provider.call(REQUEST);
  }
  it("12 个选择帧，末帧携带用量和独立用量等价", async () => {
    expect(head).toHaveLength(11);
    const together = await replay([...head, data(chunk({ finishReason: "stop", usage }))]);
    expect(together).toEqual(
      await replay([
        ...head,
        data(chunk({ finishReason: "stop" })),
        data(chunk({ emptyChoices: true, usage }))
      ])
    );
    expect(together).toMatchObject({
      content: "雾港来信写明潮汐时刻表",
      status: "succeeded",
      usage: { inputTokens: 5, cacheHitTokens: 2, outputTokens: 11 }
    });
  });
  it.each(["aborted", "length"] as const)(
    "有用量的 %s 保留已输出内容的费用但拒绝交稿",
    async (finishReason) => {
      const result = await replay([...head, data(chunk({ finishReason, usage }))]);
      expect(result).toMatchObject({ status: "partial_failed", finishReason, usage: { outputTokens: 11 } });
    }
  );
  it.each([
    [
      "重复结束",
      [chunk({ finishReason: "stop" }), chunk({ finishReason: "stop" }), chunk({ emptyChoices: true, usage })]
    ],
    [
      "终态后附文",
      [chunk({ finishReason: "stop" }), chunk({ content: "新" }), chunk({ emptyChoices: true, usage })]
    ],
    ["重复用量", [chunk({ finishReason: "stop", usage }), chunk({ emptyChoices: true, usage })]],
    ["未结束却有用量", [chunk({ usage })]],
    ["中断后无用量", [chunk({ finishReason: "aborted" })]],
    [
      "错误与结束并存",
      [
        {
          error: { message: "private" },
          id: "deepseek-request-1",
          model: REQUEST.model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage
        }
      ]
    ]
  ] as const)("拒绝%s", async (_name, frames) => {
    await expect(replay([...head, ...frames.map(data)])).rejects.toMatchObject({
      code: "llm.provider_protocol_error"
    });
  });
});
