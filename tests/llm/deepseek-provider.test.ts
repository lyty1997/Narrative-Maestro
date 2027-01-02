/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 DeepSeek 流式 adapter 的 SSE 解析、身份校验、usage 拆分与失败分类。
 */

import { describe, expect, it, vi } from "vitest";

import { DeepSeekProvider, LlmProviderError, NotAcceptedError } from "@narrative-maestro/llm";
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
  it("回放限流仅承认有界、单义、完整的 UTF-8 拒绝回执", async () => {
    const body = '{"error":{"type":"rate_limit_error","code":"request_not_accepted"}}';
    const json = "application/json";
    for (const [text, mime, key, accepted] of [
      [body.padEnd(1024), json, "loopback-placeholder", true],
      [body.padEnd(1025), json, "loopback-placeholder", false],
      [body, json + "; charset=utf-8, text/plain", "loopback-placeholder", false],
      [body, json, "another-test-key", false],
      [body.replace('"error":', '"error":{},"error":'), json, "loopback-placeholder", false],
      [body.replace('"error":', '"usage":{},"error":'), json, "loopback-placeholder", false],
      [body.slice(0, -1), json, "loopback-placeholder", false],
      [new Uint8Array([...encoder.encode(body), 0xff]), json, "loopback-placeholder", false]
    ] as const) {
      const response = new Response(text, { status: 429, headers: { "content-type": mime } });
      const provider = new DeepSeekProvider({
        apiKey: key,
        baseUrl: "http://127.0.0.1:18999",
        testReplay: "loopback-429",
        fetchImpl: () => Promise.resolve(response)
      });
      const outcome: unknown = await provider.call(REQUEST).catch((e: unknown) => e);
      expect(outcome).toMatchObject({ code: "llm.rate_limited" });
      expect(outcome instanceof NotAcceptedError).toBe(accepted);
      expect(response.body?.locked).toBe(false);
    }
  });

  it.each([
    ['"code":"other","\\u0063ode":"request_not_accepted"', false],
    ['"code":"request_not_accepted","code":"other"', false],
    ['"code":"request_not_accepted","code":"request_not_accepted"', false],
    ['"code":"request_not_accepted"', true]
  ] as const)("拒绝证据 %s 只在明确的本地回放生效", async (code, explicit) => {
    for (const baseUrl of [
      "https://api.deepseek.com",
      "http://127.0.0.1:18999/proxy",
      "http://127.0.0.1:18999"
    ]) {
      for (const replay of [true, false]) {
        const provider = new DeepSeekProvider({
          apiKey: "loopback-placeholder",
          baseUrl,
          ...(replay ? { testReplay: "loopback-429" as const } : {}),
          fetchImpl: () =>
            Promise.resolve(
              new Response('{"error":{"type":"rate_limit_error",' + code + "}}", {
                status: 429,
                headers: { "content-type": "application/json" }
              })
            )
        });
        const outcome: unknown = await provider.call(REQUEST).catch((e: unknown) => e);
        expect(outcome).toMatchObject({ code: "llm.rate_limited" });
        expect(outcome instanceof NotAcceptedError).toBe(
          explicit && replay && baseUrl === "http://127.0.0.1:18999"
        );
      }
    }
  });

  it("任意嵌套层的转义等价字段不能被顺序或分片掩盖，正文中的冒号和引号不参与计数", async () => {
    const frame = data(chunk({ content: 'a:"b\\":{}', finishReason: "stop", usage: TERMINAL_USAGE }));
    for (const size of [1, 9, frame.length]) {
      for (const key of [
        "id",
        "model",
        "choices",
        "index",
        "delta",
        "content",
        "reasoning_content",
        "finish_reason",
        "usage",
        ...Object.keys(TERMINAL_USAGE)
      ]) {
        const escaped = "\\u" + key.charCodeAt(0).toString(16).padStart(4, "0") + key.slice(1);
        const mutated = frame.replace('"' + key + '":', '"' + escaped + '":null,"' + key + '":');
        expect(mutated).not.toBe(frame);
        const provider = new DeepSeekProvider({
          apiKey: "placeholder",
          fetchImpl: () => Promise.resolve(sseResponse([mutated, "data: [DONE]\n\n"], size))
        });
        await expect(provider.call(REQUEST)).rejects.toMatchObject({ code: "llm.provider_protocol_error" });
      }
      const ok = new DeepSeekProvider({
        apiKey: "placeholder",
        fetchImpl: () => Promise.resolve(sseResponse([frame, "data: [DONE]\n\n"], size))
      });
      expect((await ok.call(REQUEST)).content).toBe('a:"b\\":{}');
    }
  });
  it("保持 JSON 数字语义，独立对象允许同名，单个对象内不允许折叠计数", async () => {
    const frame = data(
      chunk({
        content: "ok",
        finishReason: "stop",
        usage: { ...TERMINAL_USAGE, completion_tokens: 1, total_tokens: 101 }
      })
    )
      .replace('"completion_tokens":1', '"completion_tokens":1.00000000000000001')
      .replace('"id":', '"meta":[{"k":1},{"k":2}],"id":');
    const call = (source: string) =>
      new DeepSeekProvider({
        apiKey: "placeholder",
        fetchImpl: () => Promise.resolve(sseResponse([source, "data: [DONE]\n\n"]))
      }).call(REQUEST);
    expect((await call(frame)).usage.outputTokens).toBe(1);
    for (const duplicate of ['"k":2,"k":1', '"k":1,"\\u006b":2', '"k":{"nested":[]},"k":1']) {
      await expect(call(frame.replace('"k":1', duplicate))).rejects.toMatchObject({
        code: "llm.provider_protocol_error"
      });
    }
  });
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
  it("Retry-After 超长十进制秒数不能按缺省等待处理", async () => {
    for (const seconds of ["9007199254741", "9".repeat(320)]) {
      const provider = new DeepSeekProvider({
        apiKey: "test-key",
        fetchImpl: () =>
          Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": seconds } }))
      });
      const error: unknown = await provider.call(REQUEST).catch((cause: unknown) => cause);
      expect(error).toMatchObject({ code: "llm.rate_limited" });
      if (!(error instanceof LlmProviderError)) throw Error("应拒绝限流响应");
      expect(error.retryAfterMs).toBeGreaterThan(5000);
    }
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
  it.each(["同帧", "分帧"])("零输出计数必须与已收片段一致 %s", async (mode) => {
    const zero = { ...usage, completion_tokens: 0, total_tokens: usage.prompt_tokens };
    const run = (delta: { content?: string; reasoning?: string }, earlier = false) =>
      replay([
        ...(earlier ? [data(chunk(delta))] : []),
        data(chunk({ ...(!earlier && delta), finishReason: "stop", usage: mode === "同帧" ? zero : null })),
        ...(mode === "分帧" ? [data(chunk({ emptyChoices: true, usage: zero }))] : [])
      ]);
    await expect(run({ content: "", reasoning: "" })).resolves.toMatchObject({
      status: "failed",
      errorCode: "llm.empty_response",
      usage: { inputTokens: 5, cacheHitTokens: 2, outputTokens: 0 }
    });
    for (const earlier of [false, true])
      for (const delta of [{ content: "雾" }, { reasoning: "线索" }, { content: " " }])
        await expect(run(delta, earlier)).rejects.toMatchObject({
          code: "llm.provider_protocol_error",
          retryable: false
        });
  });
  it.each(["同帧", "分帧"])("已有思考时拒绝显式零推理计数 %s", async (mode) => {
    const run = (counts: unknown, reasoning: string, earlier = false) =>
      replay([
        ...(earlier ? [data(chunk({ reasoning }))] : []),
        data(
          chunk({
            content: "雾",
            reasoning: earlier ? null : reasoning,
            finishReason: "stop",
            usage: mode === "同帧" ? counts : null
          })
        ),
        ...(mode === "分帧" ? [data(chunk({ emptyChoices: true, usage: counts }))] : [])
      ]);
    const zero = { ...usage, completion_tokens_details: { reasoning_tokens: 0 } };
    const accepted = { status: "succeeded", content: "雾", usage: { outputTokens: 11 } };
    await expect(run(zero, "")).resolves.toMatchObject(accepted);
    await expect(run(usage, "线索")).resolves.toMatchObject(accepted);
    for (const details of [{ safety_tokens: 0 }, { reasoning_tokens: 1 }])
      await expect(run({ ...usage, completion_tokens_details: details }, "线索")).resolves.toMatchObject(
        accepted
      );
    for (const earlier of [false, true])
      await expect(run(zero, "线索", earlier)).rejects.toMatchObject({
        code: "llm.provider_protocol_error",
        retryable: false
      });
  });
  it("同帧和独立用量均核对输出上限、缓存别名和已知明细", async () => {
    const limit = REQUEST.maxOutputTokens;
    const exact = {
      ...usage,
      completion_tokens: limit,
      total_tokens: usage.prompt_tokens + limit,
      prompt_tokens_details: { cached_tokens: usage.prompt_cache_hit_tokens },
      completion_tokens_details: { safety_tokens: 1, reasoning_tokens: 10, other: "渠道扩展" }
    };
    for (const together of [true, false]) {
      const run = (counts: unknown) =>
        replay([
          ...head,
          ...(together
            ? [data(chunk({ finishReason: "stop", usage: counts }))]
            : [data(chunk({ finishReason: "stop" })), data(chunk({ emptyChoices: true, usage: counts }))])
        ]);
      await expect(run(exact)).resolves.toMatchObject({ usage: { outputTokens: limit, cacheHitTokens: 2 } });
      await expect(run({ ...usage, completion_tokens_details: { safety_tokens: 0 } })).resolves.toMatchObject(
        {
          usage: { outputTokens: usage.completion_tokens }
        }
      );
      for (const change of [
        { completion_tokens: limit + 1, total_tokens: exact.total_tokens + 1 },
        { prompt_tokens_details: { cached_tokens: 1 } },
        { completion_tokens_details: { safety_tokens: -1 } },
        { completion_tokens_details: { safety_tokens: limit + 1 } },
        { completion_tokens_details: { reasoning_tokens: -1 } },
        { completion_tokens_details: { reasoning_tokens: limit + 1 } }
      ]) {
        await expect(run({ ...exact, ...change })).rejects.toMatchObject({
          code: "llm.provider_protocol_error",
          retryable: false
        });
      }
    }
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
