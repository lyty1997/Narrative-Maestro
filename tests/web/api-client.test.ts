/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Web typed JSON/SSE transport 的 policy、CSRF replay、envelope 与零自动重试不变量。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  ApiClientContractError,
  ApiError,
  defineEndpoint,
  openSse,
  requestJson,
  resetCsrfTokenForSessionEpoch,
  type JsonEndpointDefinition,
  type SseEndpointDefinition
} from "../../apps/web/src/api/client.ts";
import { createIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";

const TRACE_ID = "018f0000-0000-7000-8000-000000000001";
const REQUEST_ID = "018f0000-0000-7000-8000-000000000002";
const CHAPTER_ID = "018f0000-0000-7000-8000-000000000003";
const EMPTY_REQUEST_SCHEMA = z.object({}).strict();
const VALUE_SCHEMA = z.object({ value: z.string() }).strict();
const EVENT_SCHEMA = z.object({ type: z.literal("progress") }).strict();

interface FetchCall {
  readonly input: string | URL | Request;
  readonly init: RequestInit | undefined;
}

function successEnvelope(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({
      data,
      meta: { request_id: REQUEST_ID, trace_id: TRACE_ID }
    }),
    { status, headers: { "content-type": "application/json; charset=utf-8" } }
  );
}

function errorEnvelope(errorCode: string, status: number): Response {
  return new Response(
    JSON.stringify({
      error_code: errorCode,
      params: {},
      request_id: REQUEST_ID,
      trace_id: TRACE_ID
    }),
    { status, headers: { "content-type": "application/json; charset=utf-8" } }
  );
}

function csrfEnvelope(token: string): Response {
  return successEnvelope({ csrf_token: token });
}

function stubFetch(responder: (call: FetchCall, index: number) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const call = { input, init };
    calls.push(call);
    return Promise.resolve(responder(call, calls.length - 1));
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

function headersOf(call: FetchCall): Headers {
  return new Headers(call.init?.headers);
}

function createGetEndpoint(path = "/api/v1/probe") {
  return defineEndpoint({
    method: "GET",
    path: () => path,
    requestSchema: EMPTY_REQUEST_SCHEMA,
    responseSchema: VALUE_SCHEMA,
    policy: { csrf: "none", idempotency: "forbidden", response: "json" }
  });
}

function createRequiredPostEndpoint() {
  const requestSchema = z
    .object({
      chapterId: z.string(),
      body: z.object({ prompt: z.string() }).strict()
    })
    .strict();
  return defineEndpoint({
    method: "POST",
    path: (request) => `/api/v1/chapters/${request.chapterId}/generate`,
    requestSchema,
    body: (request) => request.body,
    responseSchema: VALUE_SCHEMA,
    policy: { csrf: "required", idempotency: "required", response: "json" }
  });
}

function createForbiddenPatchEndpoint() {
  const requestSchema = z.object({ body: z.object({ title: z.string() }).strict() }).strict();
  return defineEndpoint({
    method: "PATCH",
    path: () => "/api/v1/rules/current",
    requestSchema,
    body: (request) => request.body,
    responseSchema: VALUE_SCHEMA,
    policy: { csrf: "required", idempotency: "forbidden", response: "json" }
  });
}

afterEach(() => {
  resetCsrfTokenForSessionEpoch();
  vi.unstubAllGlobals();
});

describe("requestJson", () => {
  it("GET success：固定同源 path、cookie、trace，并校验 success envelope/data schema", async () => {
    const { calls } = stubFetch(() => successEnvelope({ value: "ok" }));
    const controller = new AbortController();

    const result = await requestJson(createGetEndpoint(), {
      input: {},
      context: { traceId: TRACE_ID, signal: controller.signal }
    });

    expect(result).toEqual({
      data: { value: "ok" },
      meta: { request_id: REQUEST_ID, trace_id: TRACE_ID }
    });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call).toBeDefined();
    if (call === undefined) return;
    expect(call.input).toBe("/api/v1/probe");
    expect(call.init).toMatchObject({ method: "GET", credentials: "include", signal: controller.signal });
    expect(headersOf(call).get("accept")).toBe("application/json");
    expect(headersOf(call).get("x-trace-id")).toBe(TRACE_ID);
    expect(headersOf(call).has("x-csrf-token")).toBe(false);
    expect(headersOf(call).has("idempotency-key")).toBe(false);
  });

  it("required/forbidden 写请求按显式 policy 注入 CSRF/key，不从 method 猜幂等", async () => {
    const { calls } = stubFetch((_call, index) =>
      index === 0 ? csrfEnvelope("csrf-one") : successEnvelope({ value: "written" })
    );
    const key = createIdempotencyKey("chapter.generate");

    await requestJson(createRequiredPostEndpoint(), {
      input: { chapterId: CHAPTER_ID, body: { prompt: "draft" } },
      context: { traceId: TRACE_ID, idempotencyKey: key }
    });

    expect(calls).toHaveLength(2);
    const csrfCall = calls[0];
    const writeCall = calls[1];
    expect(csrfCall?.input).toBe("/api/auth/csrf");
    expect(writeCall?.input).toBe(`/api/v1/chapters/${CHAPTER_ID}/generate`);
    expect(writeCall?.init).toMatchObject({
      method: "POST",
      credentials: "include",
      body: JSON.stringify({ prompt: "draft" })
    });
    if (writeCall === undefined) return;
    expect(headersOf(writeCall).get("content-type")).toBe("application/json");
    expect(headersOf(writeCall).get("x-csrf-token")).toBe("csrf-one");
    expect(headersOf(writeCall).get("idempotency-key")).toBe(key);

    resetCsrfTokenForSessionEpoch();
    const forbiddenCalls = stubFetch((_call, index) =>
      index === 0 ? csrfEnvelope("csrf-two") : successEnvelope({ value: "patched" })
    ).calls;
    await requestJson(createForbiddenPatchEndpoint(), {
      input: { body: { title: "new" } },
      context: { traceId: TRACE_ID }
    });
    expect(forbiddenCalls).toHaveLength(2);
    const forbiddenWrite = forbiddenCalls[1];
    expect(forbiddenWrite).toBeDefined();
    if (forbiddenWrite === undefined) return;
    expect(headersOf(forbiddenWrite).has("idempotency-key")).toBe(false);
  });

  it("auth.csrf_invalid 只刷新并原样 replay 一次 body/trace/key", async () => {
    const { calls } = stubFetch((_call, index) => {
      switch (index) {
        case 0:
          return csrfEnvelope("csrf-old");
        case 1:
          return errorEnvelope("auth.csrf_invalid", 403);
        case 2:
          return csrfEnvelope("csrf-new");
        case 3:
          return successEnvelope({ value: "done" });
        default:
          throw new Error("unexpected fetch");
      }
    });
    const key = createIdempotencyKey("chapter.generate");

    await requestJson(createRequiredPostEndpoint(), {
      input: { chapterId: CHAPTER_ID, body: { prompt: "same bytes" } },
      context: { traceId: TRACE_ID, idempotencyKey: key }
    });

    expect(calls).toHaveLength(4);
    const firstWrite = calls[1];
    const secondWrite = calls[3];
    expect(firstWrite?.init?.body).toBe(secondWrite?.init?.body);
    expect(firstWrite).toBeDefined();
    expect(secondWrite).toBeDefined();
    if (firstWrite === undefined || secondWrite === undefined) return;
    expect(headersOf(firstWrite).get("x-trace-id")).toBe(headersOf(secondWrite).get("x-trace-id"));
    expect(headersOf(firstWrite).get("idempotency-key")).toBe(headersOf(secondWrite).get("idempotency-key"));
    expect(headersOf(firstWrite).get("x-csrf-token")).toBe("csrf-old");
    expect(headersOf(secondWrite).get("x-csrf-token")).toBe("csrf-new");
  });

  it("第二次 CSRF 失败抛 ApiError 且不发生第三次 operation fetch", async () => {
    const { calls } = stubFetch((_call, index) => {
      if (index === 0) return csrfEnvelope("csrf-old");
      if (index === 1) return errorEnvelope("auth.csrf_invalid", 403);
      if (index === 2) return csrfEnvelope("csrf-new");
      return errorEnvelope("auth.csrf_invalid", 403);
    });

    await expect(
      requestJson(createRequiredPostEndpoint(), {
        input: { chapterId: CHAPTER_ID, body: { prompt: "same" } },
        context: {
          traceId: TRACE_ID,
          idempotencyKey: createIdempotencyKey("chapter.generate")
        }
      })
    ).rejects.toMatchObject({ name: "ApiError", errorCode: "auth.csrf_invalid", httpStatus: 403 });
    expect(calls).toHaveLength(4);
  });

  it("同一登录 epoch 复用内存 token，显式 epoch reset 后重新读取", async () => {
    let csrfReads = 0;
    const { calls } = stubFetch((call) => {
      if (call.input === "/api/auth/csrf") {
        csrfReads += 1;
        return csrfEnvelope(`csrf-${String(csrfReads)}`);
      }
      return successEnvelope({ value: "written" });
    });
    const endpoint = createForbiddenPatchEndpoint();
    const options = {
      input: { body: { title: "same epoch" } },
      context: { traceId: TRACE_ID }
    } as const;

    await requestJson(endpoint, options);
    await requestJson(endpoint, options);
    expect(csrfReads).toBe(1);
    expect(calls).toHaveLength(3);

    resetCsrfTokenForSessionEpoch();
    await requestJson(endpoint, options);
    expect(csrfReads).toBe(2);
    expect(calls).toHaveLength(5);
  });

  it("普通网络失败不自动 retry", async () => {
    const { fetchMock } = stubFetch(() => Promise.reject(new TypeError("network down")));

    await expect(
      requestJson(createGetEndpoint(), { input: {}, context: { traceId: TRACE_ID } })
    ).rejects.toThrow("network down");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("非 2xx 合法 envelope 转为 ApiError，malformed Content-Type/envelope fail loud", async () => {
    stubFetch(() => errorEnvelope("project.not_found", 404));
    const apiError = await requestJson(createGetEndpoint(), {
      input: {},
      context: { traceId: TRACE_ID }
    }).catch((error: unknown) => error);
    expect(apiError).toBeInstanceOf(ApiError);
    expect(apiError).toMatchObject({
      errorCode: "project.not_found",
      params: {},
      httpStatus: 404,
      requestId: REQUEST_ID,
      traceId: TRACE_ID
    });

    vi.unstubAllGlobals();
    stubFetch(() => new Response(JSON.stringify({ data: { value: "x" } }), { status: 200 }));
    await expect(
      requestJson(createGetEndpoint(), { input: {}, context: { traceId: TRACE_ID } })
    ).rejects.toMatchObject({ reason: "unexpected_content_type" });

    vi.unstubAllGlobals();
    stubFetch(
      () =>
        new Response(JSON.stringify({ data: { value: "x" } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
    );
    await expect(
      requestJson(createGetEndpoint(), { input: {}, context: { traceId: TRACE_ID } })
    ).rejects.toMatchObject({ reason: "malformed_success_envelope" });
  });
});

describe("openSse", () => {
  it("复用同一 header/policy/error 管线，只交付 byte stream 与 event schema", async () => {
    const bytes = new TextEncoder().encode('data: {"type":"progress"}\n\n');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      }
    });
    const { calls } = stubFetch((_call, index) =>
      index === 0
        ? csrfEnvelope("csrf-stream")
        : new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } })
    );
    const requestSchema = z.object({ body: z.object({ mode: z.literal("draft") }).strict() }).strict();
    const endpoint = defineEndpoint({
      method: "POST",
      path: () => `/api/v1/chapters/${CHAPTER_ID}/generate`,
      requestSchema,
      body: (request) => request.body,
      eventSchema: EVENT_SCHEMA,
      policy: { csrf: "required", idempotency: "required", response: "sse" }
    });

    const result = await openSse(endpoint, {
      input: { body: { mode: "draft" } },
      context: {
        traceId: TRACE_ID,
        idempotencyKey: createIdempotencyKey("chapter.generate")
      }
    });

    expect(result.eventSchema).toBe(EVENT_SCHEMA);
    expect(await new Response(result.stream).text()).toBe('data: {"type":"progress"}\n\n');
    expect(calls).toHaveLength(2);
    const streamCall = calls[1];
    expect(streamCall).toBeDefined();
    if (streamCall === undefined) return;
    expect(headersOf(streamCall).get("accept")).toBe("text/event-stream");
  });

  it("成功 SSE 断流不自动 reconnect/replay", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        controller.error(new Error("stream cut"));
      }
    });
    const { fetchMock } = stubFetch(
      () => new Response(stream, { headers: { "content-type": "text/event-stream" } })
    );
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });

    const result = await openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } });
    await expect(result.stream.getReader().read()).rejects.toThrow("stream cut");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("SSE success 必须是 event-stream 且必须有 body", async () => {
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });
    stubFetch(() => successEnvelope({ value: "not-stream" }));
    await expect(openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } })).rejects.toMatchObject({
      reason: "unexpected_content_type"
    });

    vi.unstubAllGlobals();
    stubFetch(() => new Response(null, { headers: { "content-type": "text/event-stream" } }));
    await expect(openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } })).rejects.toMatchObject({
      reason: "missing_sse_body"
    });
  });
});

describe("endpoint policy fail loud", () => {
  it("definition 的 response schema 与 safe-method policy 矛盾立即拒绝", () => {
    expect(() =>
      defineEndpoint({
        method: "GET",
        path: () => "/api/v1/probe",
        requestSchema: EMPTY_REQUEST_SCHEMA,
        body: () => ({}),
        responseSchema: VALUE_SCHEMA,
        policy: { csrf: "none", idempotency: "forbidden", response: "json" }
      })
    ).toThrow(ApiClientContractError);

    const invalid = {
      method: "POST",
      path: () => "/api/v1/probe",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      responseSchema: VALUE_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      policy: { csrf: "required", idempotency: "forbidden", response: "json" }
    } as unknown as JsonEndpointDefinition<
      typeof EMPTY_REQUEST_SCHEMA,
      typeof VALUE_SCHEMA,
      { csrf: "required"; idempotency: "forbidden"; response: "json" }
    >;
    expect(() => defineEndpoint(invalid)).toThrow(ApiClientContractError);
  });

  it.each([
    "https://api.example.test/api/v1/probe",
    "//api.example.test/api/v1/probe",
    "/other/probe",
    "/api/%2e%2e/escape",
    "/api/v1/probe#fragment"
  ])("非法或跨 origin path 在 fetch 前拒绝：%s", async (path) => {
    const { fetchMock } = stubFetch(() => successEnvelope({ value: "never" }));
    await expect(
      requestJson(createGetEndpoint(path), { input: {}, context: { traceId: TRACE_ID } })
    ).rejects.toMatchObject({ reason: "invalid_api_path" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("/api/v1 写请求缺 CSRF、required/forbidden key 参数矛盾都在 fetch 前拒绝", async () => {
    const { fetchMock } = stubFetch(() => successEnvelope({ value: "never" }));
    const noCsrfEndpoint = defineEndpoint({
      method: "POST",
      path: () => "/api/v1/probe",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      responseSchema: VALUE_SCHEMA,
      policy: { csrf: "none", idempotency: "forbidden", response: "json" }
    });
    await expect(
      requestJson(noCsrfEndpoint, { input: {}, context: { traceId: TRACE_ID } })
    ).rejects.toMatchObject({ reason: "policy_conflict" });

    const required = createRequiredPostEndpoint();
    const missingKeyOptions = {
      input: { chapterId: CHAPTER_ID, body: { prompt: "x" } },
      context: { traceId: TRACE_ID }
    } as unknown as Parameters<
      typeof requestJson<
        typeof required.requestSchema,
        typeof required.responseSchema,
        typeof required.policy
      >
    >[1];
    await expect(requestJson(required, missingKeyOptions)).rejects.toMatchObject({
      reason: "policy_conflict"
    });

    const forbidden = createForbiddenPatchEndpoint();
    const unexpectedKeyOptions = {
      input: { body: { title: "x" } },
      context: { traceId: TRACE_ID, idempotencyKey: createIdempotencyKey("rule.create") }
    } as unknown as Parameters<
      typeof requestJson<
        typeof forbidden.requestSchema,
        typeof forbidden.responseSchema,
        typeof forbidden.policy
      >
    >[1];
    await expect(requestJson(forbidden, unexpectedKeyOptions)).rejects.toMatchObject({
      reason: "invalid_request_context"
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("schema 失败及 body 任意层 tenant_id/user_id 在 fetch 前拒绝", async () => {
    const { fetchMock } = stubFetch(() => successEnvelope({ value: "never" }));
    await expect(
      requestJson(createGetEndpoint(), {
        input: { extra: true } as unknown as z.input<typeof EMPTY_REQUEST_SCHEMA>,
        context: { traceId: TRACE_ID }
      })
    ).rejects.toMatchObject({ reason: "invalid_request" });

    const requestSchema = z.object({ body: z.record(z.string(), z.unknown()) }).strict();
    const endpoint = defineEndpoint({
      method: "POST",
      path: () => "/api/v1/probe",
      requestSchema,
      body: (request) => request.body,
      responseSchema: VALUE_SCHEMA,
      policy: { csrf: "required", idempotency: "forbidden", response: "json" }
    });
    await expect(
      requestJson(endpoint, {
        input: { body: { nested: { tenant_id: "forbidden" } } },
        context: { traceId: TRACE_ID }
      })
    ).rejects.toMatchObject({ reason: "forbidden_identity_field" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("JSON/SSE transport kind 交叉调用在 fetch 前拒绝", async () => {
    const { fetchMock } = stubFetch(() => successEnvelope({ value: "never" }));
    const sseEndpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });
    const forgedJsonEndpoint = sseEndpoint as unknown as JsonEndpointDefinition<
      typeof EMPTY_REQUEST_SCHEMA,
      typeof VALUE_SCHEMA
    >;
    await expect(
      requestJson(forgedJsonEndpoint, { input: {}, context: { traceId: TRACE_ID } })
    ).rejects.toMatchObject({ reason: "response_kind_mismatch" });

    const forgedSseEndpoint = createGetEndpoint() as unknown as SseEndpointDefinition<
      typeof EMPTY_REQUEST_SCHEMA,
      typeof EVENT_SCHEMA
    >;
    await expect(
      openSse(forgedSseEndpoint, { input: {}, context: { traceId: TRACE_ID } })
    ).rejects.toMatchObject({ reason: "response_kind_mismatch" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
