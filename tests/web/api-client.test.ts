/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Web typed JSON/SSE transport 的 policy、CSRF replay、envelope 与零自动重试不变量。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { WRITER_SSE_FRAMING_LIMITS } from "@narrative-maestro/shared";

import {
  ApiClientContractError,
  ApiError,
  CsrfSessionEpochChangedError,
  defineEndpoint,
  openSse,
  requestAuthLifecycleJson,
  requestAuthReconcileJson,
  requestJson,
  type JsonEndpointDefinition,
  type SseEndpointDefinition
} from "../../apps/web/src/api/client.ts";
import {
  disposeDefaultAuthEpochCoordinator,
  getDefaultAuthEpochCoordinator
} from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { ApiPreResponseNetworkError } from "../../apps/web/src/api/transport-errors.ts";

const TRACE_ID = "018f0000-0000-7000-8000-000000000001";
const REQUEST_ID = "018f0000-0000-7000-8000-000000000002";
const CHAPTER_ID = "018f0000-0000-7000-8000-000000000003";
const PROJECT_ID = "018f0000-0000-7000-8000-000000000004";
const EMPTY_REQUEST_SCHEMA = z.object({}).strict();
const VALUE_SCHEMA = z.object({ value: z.string() }).strict();
const EVENT_SCHEMA = z.object({ type: z.literal("progress") }).strict();

interface FetchCall {
  readonly input: string | URL | Request;
  readonly init: RequestInit | undefined;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) {
    throw new Error("deferred 未初始化");
  }
  return { promise, resolve };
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

const BLOCKED_TERMS = [
  {
    term: "违禁词",
    severity: "warning",
    category: "policy",
    positions: [
      { start: 2, end: 5 },
      { start: 9, end: 12 }
    ]
  }
] as const;

function contentSafetyErrorEnvelope(
  errorCode: "content_safety.blocked" | "content_safety.revert_blocked"
): Response {
  return new Response(
    JSON.stringify({
      error_code: errorCode,
      params: { source: "commit", severity: "warning", blocked_terms_count: 1 },
      blocked_terms_truncated: false,
      blocked_terms: BLOCKED_TERMS,
      request_id: REQUEST_ID,
      trace_id: TRACE_ID
    }),
    { status: 422, headers: { "content-type": "application/json; charset=utf-8" } }
  );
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

function createDevLoginEndpoint() {
  const requestSchema = z.object({ email: z.email(), password: z.string().min(1) }).strict();
  return defineEndpoint({
    method: "POST",
    path: () => "/api/auth/dev-login",
    requestSchema,
    body: (request) => request,
    responseSchema: z.object({ user_id: z.string() }).strict(),
    policy: { csrf: "none", idempotency: "forbidden", response: "json" }
  });
}

function createAuthMeProbeEndpoint() {
  return defineEndpoint({
    method: "GET",
    path: () => "/api/v1/auth/me",
    requestSchema: EMPTY_REQUEST_SCHEMA,
    responseSchema: VALUE_SCHEMA,
    policy: { csrf: "none", idempotency: "forbidden", response: "json" }
  });
}

function createLogoutEndpoint() {
  return defineEndpoint({
    method: "POST",
    path: () => "/api/auth/logout",
    requestSchema: EMPTY_REQUEST_SCHEMA,
    responseSchema: z.object({ ok: z.literal(true) }).strict(),
    policy: { csrf: "none", idempotency: "forbidden", response: "json" }
  });
}

async function advanceAuthEpoch(): Promise<void> {
  const coordinator = getDefaultAuthEpochCoordinator();
  await coordinator.start();
  await coordinator.runTransition("logout", (capability) => {
    capability.commitSettled();
    return Promise.resolve();
  });
}

afterEach(async () => {
  await advanceAuthEpoch();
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
    expect(headersOf(call).has("x-maestro-version")).toBe(false);
    expect(headersOf(call).has("x-csrf-token")).toBe(false);
    expect(headersOf(call).has("idempotency-key")).toBe(false);
  });

  it("只有授权列表的新版读取携带协议头，预览、写入和通用查询禁止混用", async () => {
    const grants = "/api/v1/projects/" + PROJECT_ID + "/cli-grants";
    const { calls } = stubFetch((call) =>
      call.input === grants + "?limit=20"
        ? Response.json({
            data: { value: "ok" },
            meta: { request_id: REQUEST_ID, trace_id: TRACE_ID, active_grant_id: null },
            page: { limit: 20, cursor: null, next_cursor: null, has_more: false }
          })
        : successEnvelope({ value: "ok" })
    );
    const send = (path: string, method: "GET" | "POST" = "GET") =>
      requestJson(
        defineEndpoint({
          method,
          path: () => path,
          requestSchema: EMPTY_REQUEST_SCHEMA,
          responseSchema: VALUE_SCHEMA,
          policy: {
            csrf: method === "POST" ? "required" : "none",
            idempotency: "forbidden",
            response: "json",
            cliReadVersion: 2
          }
        }),
        { input: {}, context: { traceId: TRACE_ID } }
      );
    for (const path of [grants + "?limit=20", "/api/v1/cli-catalog-grants"]) await send(path);
    for (const path of ["/api/v1/probe", "/api/v1/cli-pair-previews", grants + "/x/revoke"])
      await expect(send(path)).rejects.toMatchObject({ reason: "policy_conflict" });
    await expect(send(grants, "POST")).rejects.toMatchObject({ reason: "policy_conflict" });
    expect(calls.map((call) => headersOf(call).get("x-maestro-version"))).toEqual(["2", "2"]);
  });

  it("v3 单书授权接受 201 单条回执，同路径列表仍须包含分页和当前授权", async () => {
    const path = "/api/v1/projects/" + PROJECT_ID + "/cli-grants";
    const { calls } = stubFetch((call) =>
      call.input === "/api/auth/csrf"
        ? csrfEnvelope("csrf-one")
        : successEnvelope({ value: "ok" }, call.init?.method === "POST" ? 201 : 200)
    );
    const endpoint = {
      path: () => path,
      requestSchema: EMPTY_REQUEST_SCHEMA,
      responseSchema: VALUE_SCHEMA
    };
    const created = await requestJson(
      defineEndpoint({
        ...endpoint,
        method: "POST",
        body: (input) => input,
        policy: { csrf: "required", idempotency: "required", response: "json", cliReadVersion: 3 }
      }),
      { input: {}, context: { traceId: TRACE_ID, idempotencyKey: createIdempotencyKey("cli.grant.create") } }
    );
    expect(created.data.value).toBe("ok");
    await expect(
      requestJson(
        defineEndpoint({
          ...endpoint,
          method: "GET",
          policy: { csrf: "none", idempotency: "forbidden", response: "json", cliReadVersion: 3 }
        }),
        { input: {}, context: { traceId: TRACE_ID } }
      )
    ).rejects.toMatchObject({ reason: "malformed_success_envelope" });
    expect(calls.filter((call) => call.init?.method === "POST")).toHaveLength(1);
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

    await advanceAuthEpoch();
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

  it("同一登录 epoch 复用内存 token，显式 epoch reset 后刷新", async () => {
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

    await advanceAuthEpoch();
    await requestJson(endpoint, options);
    expect(csrfReads).toBe(2);
    expect(calls).toHaveLength(5);
  });

  it("CSRF load pending 时切换 epoch，旧 mutation 拒绝且不发业务请求", async () => {
    const csrfResponse = deferred<Response>();
    const { calls } = stubFetch((_call, index) => {
      if (index === 0) return csrfResponse.promise;
      return successEnvelope({ value: "must-not-run" });
    });
    const request = requestJson(createForbiddenPatchEndpoint(), {
      input: { body: { title: "old epoch" } },
      context: { traceId: TRACE_ID }
    });
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });

    const rejection = expect(request).rejects.toBeInstanceOf(CsrfSessionEpochChangedError);
    const epochChange = advanceAuthEpoch();
    await rejection;
    csrfResponse.resolve(csrfEnvelope("csrf-old"));
    await epochChange;
    await Promise.resolve();

    expect(calls.map((call) => call.input)).toEqual(["/api/auth/csrf"]);
  });

  it("业务请求 pending 时切换 epoch，迟到 csrf_invalid 不得刷新或 replay", async () => {
    const writeResponse = deferred<Response>();
    const { calls } = stubFetch((_call, index) => {
      if (index === 0) return csrfEnvelope("csrf-old");
      if (index === 1) return writeResponse.promise;
      throw new Error("旧 epoch 不得继续 fetch");
    });
    const request = requestJson(createForbiddenPatchEndpoint(), {
      input: { body: { title: "old epoch" } },
      context: { traceId: TRACE_ID }
    });
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });

    await advanceAuthEpoch();
    const rejection = expect(request).rejects.toBeInstanceOf(CsrfSessionEpochChangedError);
    writeResponse.resolve(errorEnvelope("auth.csrf_invalid", 403));
    await rejection;

    expect(calls).toHaveLength(2);
  });

  it("成功响应 body pending 时切换 epoch，旧结果不得交付给新页面状态", async () => {
    let responseBody: ReadableStreamDefaultController<Uint8Array> | undefined;
    const delayedResponse = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          responseBody = controller;
        }
      }),
      { headers: { "content-type": "application/json" } }
    );
    const { calls } = stubFetch((_call, index) => (index === 0 ? csrfEnvelope("csrf-old") : delayedResponse));
    const request = requestJson(createForbiddenPatchEndpoint(), {
      input: { body: { title: "old epoch" } },
      context: { traceId: TRACE_ID }
    });
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });

    await advanceAuthEpoch();
    const rejection = expect(request).rejects.toBeInstanceOf(CsrfSessionEpochChangedError);
    responseBody?.enqueue(
      new TextEncoder().encode(
        JSON.stringify({ data: { value: "stale" }, meta: { request_id: REQUEST_ID, trace_id: TRACE_ID } })
      )
    );
    responseBody?.close();
    await rejection;
  });

  it("csrf:none GET pending 时切换 epoch，旧用户响应不得交付", async () => {
    const getResponse = deferred<Response>();
    const { calls } = stubFetch(() => getResponse.promise);
    const request = requestJson(createGetEndpoint(), {
      input: {},
      context: { traceId: TRACE_ID }
    });
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });

    const rejection = expect(request).rejects.toBeInstanceOf(CsrfSessionEpochChangedError);
    await advanceAuthEpoch();
    await rejection;
    getResponse.resolve(successEnvelope({ value: "old-user-data" }));
    await Promise.resolve();
  });

  it("transport 对 pre-response fetch TypeError 只调用一次并输出名义网络错误", async () => {
    const { fetchMock } = stubFetch(() => Promise.reject(new TypeError("network down")));

    const error = await requestJson(createGetEndpoint(), {
      input: {},
      context: { traceId: TRACE_ID }
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ApiPreResponseNetworkError);
    if (!(error instanceof ApiPreResponseNetworkError) || !(error.cause instanceof TypeError)) {
      throw new Error("预期带 TypeError cause 的 ApiPreResponseNetworkError");
    }
    expect(error.cause.message).toBe("network down");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("调用方 abort 的 TypeError reason 原样传播，不伪装成可 retry 网络错误", async () => {
    const controller = new AbortController();
    const abortReason = new TypeError("caller cancelled");
    controller.abort(abortReason);
    const { fetchMock } = stubFetch(() => Promise.reject(new TypeError("fetch observed abort")));

    const error = await requestJson(createGetEndpoint(), {
      input: {},
      context: { traceId: TRACE_ID, signal: controller.signal }
    }).catch((cause: unknown) => cause);

    expect(error).toBe(abortReason);
    expect(error).not.toBeInstanceOf(ApiPreResponseNetworkError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("QueryClient 只重试 transport 标记的 pre-response 失败", async () => {
    const { fetchMock } = stubFetch((_call, index) =>
      index === 0 ? Promise.reject(new TypeError("network down")) : successEnvelope({ value: "ok" })
    );
    const client = createAppQueryClient("browser");
    const key = qk.project(PROJECT_ID);
    client.setQueryDefaults(key, { retryDelay: 0 });

    const result = await client.query({
      queryKey: key,
      queryFn: async () =>
        (
          await requestJson(createGetEndpoint(), {
            input: {},
            context: { traceId: TRACE_ID }
          })
        ).data.value
    });

    expect(result).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it("HTTP Response 已返回后的 body TypeError 不触发 query retry", async () => {
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError("response body failed"));
        }
      }),
      { headers: { "content-type": "application/json" } }
    );
    const { fetchMock } = stubFetch(() => response);
    const client = createAppQueryClient("browser");
    const key = qk.project(PROJECT_ID);
    client.setQueryDefaults(key, { retryDelay: 0 });

    await expect(
      client.query({
        queryKey: key,
        queryFn: () =>
          requestJson(createGetEndpoint(), {
            input: {},
            context: { traceId: TRACE_ID }
          })
      })
    ).rejects.toMatchObject({
      name: "ApiResponseReadError",
      httpStatus: 200,
      cause: { name: "TypeError", message: "response body failed" }
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    client.clear();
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
    if (!(apiError instanceof ApiError)) {
      throw new Error("预期 ApiError");
    }
    expect(apiError.blockedTerms).toBeUndefined();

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

  it("JSON Content-Type 拒绝路径会等待 pending body cancel 收敛", async () => {
    const cancelGate = deferred<undefined>();
    const cancelSource = vi.fn(() => cancelGate.promise);
    const source = new ReadableStream<Uint8Array>({ cancel: cancelSource });
    stubFetch(() => new Response(source));
    const outcome = requestJson(createGetEndpoint(), {
      input: {},
      context: { traceId: TRACE_ID }
    }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error })
    );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    await vi.waitFor(() => {
      expect(cancelSource).toHaveBeenCalledOnce();
    });
    expect(settled).toBe(false);
    cancelGate.resolve(undefined);

    await expect(outcome).resolves.toMatchObject({
      status: "rejected",
      error: { reason: "unexpected_content_type" }
    });
  });

  it("content_safety.blocked 在 ApiError 保留已验证的高亮位置", async () => {
    stubFetch(() => contentSafetyErrorEnvelope("content_safety.blocked"));

    const error = await requestJson(createGetEndpoint(), {
      input: {},
      context: { traceId: TRACE_ID }
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      errorCode: "content_safety.blocked",
      params: { source: "commit", severity: "warning", blocked_terms_count: 1 },
      blockedTerms: BLOCKED_TERMS,
      blockedTermsTruncated: false
    });
  });

  it("截断 content-safety 快照保留真实 count/severity 与 truncated 标记", async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify({
            error_code: "content_safety.blocked",
            params: { source: "commit", severity: "critical", blocked_terms_count: 2 },
            blocked_terms_truncated: true,
            blocked_terms: BLOCKED_TERMS,
            request_id: REQUEST_ID,
            trace_id: TRACE_ID
          }),
          { status: 422, headers: { "content-type": "application/json" } }
        )
    );

    const error = await requestJson(createGetEndpoint(), {
      input: {},
      context: { traceId: TRACE_ID }
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      params: { severity: "critical", blocked_terms_count: 2 },
      blockedTerms: BLOCKED_TERMS,
      blockedTermsTruncated: true
    });
  });

  it.each([
    {
      name: "安全错误缺 blocked_terms",
      body: {
        error_code: "content_safety.blocked",
        params: { source: "commit", severity: "warning", blocked_terms_count: 1 },
        request_id: REQUEST_ID,
        trace_id: TRACE_ID
      }
    },
    {
      name: "安全错误位置非法",
      body: {
        error_code: "content_safety.blocked",
        params: { source: "commit", severity: "warning", blocked_terms_count: 1 },
        blocked_terms_truncated: false,
        blocked_terms: [
          { term: "违禁词", severity: "warning", category: "policy", positions: [{ start: 5, end: 5 }] }
        ],
        request_id: REQUEST_ID,
        trace_id: TRACE_ID
      }
    },
    {
      name: "安全错误缺 blocked_terms_truncated",
      body: {
        error_code: "content_safety.blocked",
        params: { source: "commit", severity: "warning", blocked_terms_count: 1 },
        blocked_terms: BLOCKED_TERMS,
        request_id: REQUEST_ID,
        trace_id: TRACE_ID
      }
    },
    {
      name: "仅截断 positions 的安全错误夸大 severity",
      body: {
        error_code: "content_safety.blocked",
        params: { source: "commit", severity: "critical", blocked_terms_count: 1 },
        blocked_terms_truncated: true,
        blocked_terms: BLOCKED_TERMS,
        request_id: REQUEST_ID,
        trace_id: TRACE_ID
      }
    },
    {
      name: "普通错误夹带 blocked_terms",
      body: {
        error_code: "project.not_found",
        params: {},
        blocked_terms_truncated: false,
        blocked_terms: BLOCKED_TERMS,
        request_id: REQUEST_ID,
        trace_id: TRACE_ID
      }
    }
  ])("专用错误封套 fail closed：$name", async ({ body }) => {
    stubFetch(
      () =>
        new Response(JSON.stringify(body), {
          status: 422,
          headers: { "content-type": "application/json" }
        })
    );

    await expect(
      requestJson(createGetEndpoint(), { input: {}, context: { traceId: TRACE_ID } })
    ).rejects.toMatchObject({ reason: "malformed_error_envelope" });
  });
});

describe("auth transition control plane", () => {
  it("通用 requestJson 拒绝 auth lifecycle，exclusive capability 内 409 后只 auth/me 对账", async () => {
    const { calls, fetchMock } = stubFetch((_call, index) =>
      index === 0
        ? errorEnvelope("auth.session_already_active", 409)
        : successEnvelope({ value: "existing-session" })
    );
    const loginEndpoint = createDevLoginEndpoint();
    const loginOptions = {
      input: { email: "dev@test.local", password: "dev-password" },
      context: { traceId: TRACE_ID }
    } as const;

    await expect(requestJson(loginEndpoint, loginOptions)).rejects.toMatchObject({
      reason: "auth_transition_required"
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const coordinator = getDefaultAuthEpochCoordinator();
    await coordinator.start();
    await coordinator.runTransition("login", async (capability) => {
      await expect(
        requestAuthLifecycleJson(
          createLogoutEndpoint(),
          { input: {}, context: { traceId: TRACE_ID } },
          capability
        )
      ).rejects.toMatchObject({ reason: "auth_transition_required" });
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(requestAuthLifecycleJson(loginEndpoint, loginOptions, capability)).rejects.toMatchObject({
        name: "ApiError",
        errorCode: "auth.session_already_active",
        httpStatus: 409
      });
      const reconciled = await requestAuthReconcileJson(
        createAuthMeProbeEndpoint(),
        { input: {}, context: { traceId: TRACE_ID } },
        capability
      );
      expect(reconciled.data).toEqual({ value: "existing-session" });
      capability.commitSettled();
    });

    expect(calls.map((call) => call.input)).toEqual(["/api/auth/dev-login", "/api/v1/auth/me"]);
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
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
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
    expect(result.sseFramingLimits).toBe(WRITER_SSE_FRAMING_LIMITS);
    expect(await new Response(result.stream).text()).toBe('data: {"type":"progress"}\n\n');
    expect(calls).toHaveLength(2);
    const streamCall = calls[1];
    expect(streamCall).toBeDefined();
    if (streamCall === undefined) return;
    expect(headersOf(streamCall).get("accept")).toBe("text/event-stream");
  });

  it("SSE 非 2xx 的 content_safety.revert_blocked 同样保留 blockedTerms", async () => {
    stubFetch(() => contentSafetyErrorEnvelope("content_safety.revert_blocked"));
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });

    const error = await openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } }).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      errorCode: "content_safety.revert_blocked",
      blockedTerms: BLOCKED_TERMS,
      blockedTermsTruncated: false
    });
  });

  it("csrf:none SSE 握手取消后迟到 Response 会退休 body 并纳入 coordinator 收敛", async () => {
    const sseResponse = deferred<Response>();
    const { calls } = stubFetch(() => sseResponse.promise);
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });
    const request = openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } });
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });

    const rejection = expect(request).rejects.toBeInstanceOf(CsrfSessionEpochChangedError);
    await advanceAuthEpoch();
    await rejection;

    const cancelGate = deferred<undefined>();
    const cancelSource = vi.fn(() => cancelGate.promise);
    const lateSource = new ReadableStream<Uint8Array>({ cancel: cancelSource });
    sseResponse.resolve(new Response(lateSource, { headers: { "content-type": "text/event-stream" } }));
    await vi.waitFor(() => {
      expect(cancelSource).toHaveBeenCalledOnce();
    });

    let disposalSettled = false;
    const disposal = disposeDefaultAuthEpochCoordinator().then(() => {
      disposalSettled = true;
    });
    await Promise.resolve();
    expect(disposalSettled).toBe(false);
    cancelGate.resolve(undefined);
    await disposal;
  });

  it("SSE Response 已交付给 session waiter 后，post-delivery epoch fence 失败仍退休 body", async () => {
    const cancelGate = deferred<undefined>();
    const cancelSource = vi.fn(() => cancelGate.promise);
    const source = new ReadableStream<Uint8Array>({ cancel: cancelSource });
    stubFetch(() => new Response(source, { headers: { "content-type": "text/event-stream" } }));
    const coordinator = getDefaultAuthEpochCoordinator();
    await coordinator.start();
    const assertCurrent = coordinator.assertCurrent.bind(coordinator);
    let checks = 0;
    const assertSpy = vi.spyOn(coordinator, "assertCurrent").mockImplementation((lease) => {
      checks += 1;
      if (checks === 2) {
        throw new CsrfSessionEpochChangedError("post-delivery epoch changed");
      }
      assertCurrent(lease);
    });
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });

    try {
      const outcome = openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } }).then(
        () => ({ status: "fulfilled" as const }),
        (error: unknown) => ({ status: "rejected" as const, error })
      );
      let openingSettled = false;
      void outcome.then(() => {
        openingSettled = true;
      });

      await vi.waitFor(() => {
        expect(cancelSource).toHaveBeenCalledOnce();
      });
      expect(openingSettled).toBe(false);
      cancelGate.resolve(undefined);
      await expect(outcome).resolves.toMatchObject({
        status: "rejected",
        error: { name: "AuthEpochChangedError" }
      });
    } finally {
      assertSpy.mockRestore();
    }
  });

  it("SSE fetch 同步重入 dispose 前已登记迟到 Response retirement", async () => {
    const cancelGate = deferred<undefined>();
    const cancelSource = vi.fn(() => cancelGate.promise);
    const lateSource = new ReadableStream<Uint8Array>({ cancel: cancelSource });
    let disposal: Promise<void> | undefined;
    let disposalSettled = false;
    stubFetch(() => {
      disposal = disposeDefaultAuthEpochCoordinator().then(() => {
        disposalSettled = true;
      });
      return new Response(lateSource, { headers: { "content-type": "text/event-stream" } });
    });
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });
    const outcome = openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error })
    );

    await vi.waitFor(() => {
      expect(cancelSource).toHaveBeenCalledOnce();
    });
    expect(disposalSettled).toBe(false);
    cancelGate.resolve(undefined);
    const pendingDisposal = disposal;
    if (pendingDisposal === undefined) {
      throw new Error("fetch 未同步触发 coordinator dispose");
    }
    await pendingDisposal;
    await expect(outcome).resolves.toMatchObject({ status: "rejected" });
  });

  it("SSE 已握手后切换 epoch，fenced stream 立即报错并只 cancel source 一次", async () => {
    const cancelSource = vi.fn(() => Promise.resolve());
    const source = new ReadableStream<Uint8Array>({ cancel: cancelSource });
    stubFetch(() => new Response(source, { headers: { "content-type": "text/event-stream" } }));
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });
    const result = await openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } });
    const reader = result.stream.getReader();
    const pendingRead = reader.read();

    await advanceAuthEpoch();
    await expect(pendingRead).rejects.toBeInstanceOf(CsrfSessionEpochChangedError);
    await reader.cancel().catch(() => undefined);
    expect(cancelSource).toHaveBeenCalledOnce();
  });

  it("coordinator dispose 等已建立 SSE source cancel 真正 settle 后才完成", async () => {
    const cancelGate = deferred<undefined>();
    const cancelSource = vi.fn(() => cancelGate.promise);
    const source = new ReadableStream<Uint8Array>({ cancel: cancelSource });
    stubFetch(() => new Response(source, { headers: { "content-type": "text/event-stream" } }));
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });
    const result = await openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } });
    const pendingRead = result.stream.getReader().read();
    const pendingReadRejection = expect(pendingRead).rejects.toBeInstanceOf(CsrfSessionEpochChangedError);
    let disposeCompleted = false;

    const disposal = disposeDefaultAuthEpochCoordinator().then(() => {
      disposeCompleted = true;
    });
    await vi.waitFor(() => {
      expect(cancelSource).toHaveBeenCalledOnce();
    });
    expect(disposeCompleted).toBe(false);
    cancelGate.resolve(undefined);
    await disposal;
    await pendingReadRejection;
    expect(disposeCompleted).toBe(true);
  });

  it("已交付 SSE 的 consumer cancel 先登记，source 同步重入 dispose 也会共同收敛", async () => {
    const cancelGate = deferred<undefined>();
    let disposal: Promise<void> | undefined;
    let disposalSettled = false;
    const cancelSource = vi.fn(() => {
      disposal = disposeDefaultAuthEpochCoordinator().then(() => {
        disposalSettled = true;
      });
      return cancelGate.promise;
    });
    const source = new ReadableStream<Uint8Array>({ cancel: cancelSource });
    stubFetch(() => new Response(source, { headers: { "content-type": "text/event-stream" } }));
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });
    const result = await openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } });
    let cancellationSettled = false;
    const cancellation = result.stream
      .getReader()
      .cancel(new DOMException("consumer stopped", "AbortError"))
      .then(() => {
        cancellationSettled = true;
      });

    await vi.waitFor(() => {
      expect(cancelSource).toHaveBeenCalledOnce();
    });
    expect(cancellationSettled).toBe(false);
    expect(disposalSettled).toBe(false);
    cancelGate.resolve(undefined);
    const pendingDisposal = disposal;
    if (pendingDisposal === undefined) {
      throw new Error("source cancel 未同步触发 coordinator dispose");
    }
    await Promise.all([cancellation, pendingDisposal]);
    expect(cancellationSettled).toBe(true);
    expect(disposalSettled).toBe(true);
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
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });

    const result = await openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } });
    await expect(result.stream.getReader().read()).rejects.toThrow("stream cut");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("SSE Content-Type 拒绝先登记 retirement，cancel 同步重入 dispose 也会等待收敛", async () => {
    const cancelGate = deferred<undefined>();
    let disposal: Promise<void> | undefined;
    let disposalSettled = false;
    const cancelSource = vi.fn(() => {
      disposal = disposeDefaultAuthEpochCoordinator().then(() => {
        disposalSettled = true;
      });
      return cancelGate.promise;
    });
    const source = new ReadableStream<Uint8Array>({ cancel: cancelSource });
    stubFetch(() => new Response(source, { headers: { "content-type": "application/json" } }));
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });
    const outcome = openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error })
    );
    let openingSettled = false;
    void outcome.then(() => {
      openingSettled = true;
    });
    await vi.waitFor(() => {
      expect(cancelSource).toHaveBeenCalledOnce();
    });
    await Promise.resolve();
    expect(openingSettled).toBe(false);
    expect(disposalSettled).toBe(false);

    cancelGate.resolve(undefined);
    const pendingDisposal = disposal;
    if (pendingDisposal === undefined) {
      throw new Error("underlying cancel 未同步触发 coordinator dispose");
    }
    await pendingDisposal;
    await expect(outcome).resolves.toMatchObject({
      status: "rejected",
      error: { reason: "unexpected_content_type" }
    });
    expect(cancelSource).toHaveBeenCalledOnce();
  });

  it("SSE Content-Type 拒绝时 cancel 次生失败不覆盖主错误", async () => {
    const cancelSource = vi.fn(() => Promise.reject(new Error("cancel failed")));
    const source = new ReadableStream<Uint8Array>({ cancel: cancelSource });
    stubFetch(() => new Response(source, { headers: { "content-type": "application/json" } }));
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });

    await expect(openSse(endpoint, { input: {}, context: { traceId: TRACE_ID } })).rejects.toMatchObject({
      reason: "unexpected_content_type"
    });
    expect(cancelSource).toHaveBeenCalledOnce();
  });

  it("SSE success 必须有 byte stream body", async () => {
    const endpoint = defineEndpoint({
      method: "GET",
      path: () => "/api/test-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    });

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
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
      policy: { csrf: "required", idempotency: "forbidden", response: "json" }
    } as unknown as JsonEndpointDefinition<
      typeof EMPTY_REQUEST_SCHEMA,
      typeof VALUE_SCHEMA,
      { csrf: "required"; idempotency: "forbidden"; response: "json" }
    >;
    expect(() => defineEndpoint(invalid)).toThrow(ApiClientContractError);

    const invalidLimits = {
      method: "GET",
      path: () => "/api/v1/probe-stream",
      requestSchema: EMPTY_REQUEST_SCHEMA,
      eventSchema: EVENT_SCHEMA,
      sseFramingLimits: { maxLineBytes: 0, maxEventDataBytes: 1, maxDataLines: 1 },
      policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
    } as unknown as SseEndpointDefinition<typeof EMPTY_REQUEST_SCHEMA, typeof EVENT_SCHEMA>;
    expect(() => defineEndpoint(invalidLimits)).toThrow(ApiClientContractError);
  });

  it.each([
    "https://api.example.test/api/v1/probe",
    "//api.example.test/api/v1/probe",
    "/other/probe",
    "/api/%2e%2e/escape",
    "/api/auth/%2e%2e/v1/probe",
    "/api/auth/../v1/probe",
    "/api/v1/probe#fragment"
  ])("非法或跨 origin path 在 fetch 前拒绝：%s", async (path) => {
    const { fetchMock } = stubFetch(() => successEnvelope({ value: "never" }));
    await expect(
      requestJson(createGetEndpoint(path), { input: {}, context: { traceId: TRACE_ID } })
    ).rejects.toMatchObject({ reason: "invalid_api_path" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("网页传输层在取 CSRF 前拦截活动键和路径错配", async () => {
    const { fetchMock } = stubFetch(() => successEnvelope({ value: "unexpected" }));
    for (const [path, scope, method] of [
      ["/api/v1/probe", "cli.grant.activity", "POST"],
      ["/api/v1/cli-grant-activity", "project.create", "POST"],
      ["/api/v1/cli-grant-activity", "cli.grant.activity", "PATCH"],
      ["/api/v1/cli-grant-activity?scope=project", "cli.grant.activity", "POST"]
    ] as const) {
      const endpoint = defineEndpoint({
        method,
        path: () => path,
        requestSchema: EMPTY_REQUEST_SCHEMA,
        responseSchema: VALUE_SCHEMA,
        policy: { csrf: "required", idempotency: "required", response: "json" }
      });
      await expect(
        requestJson(endpoint, {
          input: {},
          context: { traceId: TRACE_ID, idempotencyKey: createIdempotencyKey(scope) }
        })
      ).rejects.toMatchObject({ reason: "policy_conflict" });
    }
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
      sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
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
