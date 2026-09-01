/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证业务 JSON/SSE 401 会同步通知唯一 Auth consumer，而 auth/me 对账不会递归触发。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { AuthMeResponse } from "@narrative-maestro/shared";

import {
  disposeDefaultAuthEpochCoordinator,
  getDefaultAuthEpochCoordinator
} from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { ApiError, defineEndpoint, openSse, requestJson } from "../../apps/web/src/api/client.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import {
  AuthSessionEventContractError,
  subscribeAuthSessionExpired
} from "../../apps/web/src/api/auth-session-events.ts";
import { createAuthTransitionCleanupPipeline } from "../../apps/web/src/features/auth/cleanup.ts";
import {
  createAuthSessionController,
  type AuthFeatureGateway
} from "../../apps/web/src/features/auth/controller.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000011";
const TRACE_ID = "018f0000-0000-7000-8000-000000000012";
let unsubscribe: (() => void) | undefined;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) throw new Error("deferred 未初始化");
  return { promise, resolve };
}

const EmptySchema = z.object({}).strict();
const JsonDataSchema = z.object({ ok: z.literal(true) }).strict();
const SESSION: AuthMeResponse = {
  user: {
    id: "018f0000-0000-7000-8000-000000000001",
    name: "作者 A",
    email: "author@example.test",
    image: null,
    timezone: "Asia/Shanghai"
  },
  tenant: {
    id: "018f0000-0000-7000-8000-000000000002",
    name: "作者 A 的工作区",
    role: "owner",
    plan: "free"
  },
  features: { graph_builder: false, stylist: false, import_analysis: false }
};

function endpoint(path: string) {
  return defineEndpoint({
    method: "GET",
    path: () => path,
    requestSchema: EmptySchema,
    responseSchema: JsonDataSchema,
    policy: { csrf: "none", idempotency: "forbidden", response: "json" }
  });
}

function sseEndpoint() {
  return defineEndpoint({
    method: "GET",
    path: () => "/api/v1/session-stream",
    requestSchema: EmptySchema,
    eventSchema: z.object({ type: z.literal("ready") }).strict(),
    sseFramingLimits: { maxLineBytes: 1_024, maxEventDataBytes: 1_024, maxDataLines: 8 },
    policy: { csrf: "none", idempotency: "forbidden", response: "sse" }
  });
}

function expiredResponse(): Response {
  return new Response(
    JSON.stringify({
      error_code: "auth.session_expired",
      params: {},
      request_id: REQUEST_ID,
      trace_id: TRACE_ID
    }),
    { status: 401, headers: { "content-type": "application/json" } }
  );
}

afterEach(async () => {
  unsubscribe?.();
  unsubscribe = undefined;
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
});

describe("business session-expired event", () => {
  it("普通 JSON 401 在旧调用方收到错误前等待 Auth consumer 隔离完成", async () => {
    const gate = deferred<undefined>();
    const listener = vi.fn(() => gate.promise);
    unsubscribe = subscribeAuthSessionExpired(listener);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(expiredResponse()))
    );

    let requestSettled = false;
    const request = requestJson(endpoint("/api/v1/projects"), {
      input: {},
      context: { traceId: TRACE_ID }
    }).finally(() => {
      requestSettled = true;
    });
    await vi.waitFor(() => {
      expect(listener).toHaveBeenCalledTimes(1);
    });
    expect(requestSettled).toBe(false);
    gate.resolve(undefined);

    await expect(request).rejects.toMatchObject({ errorCode: "auth.session_expired" });
  });

  it("SSE 握手 401 走同一通知，但 auth/me 401 不递归触发", async () => {
    const listener = vi.fn(() => Promise.resolve());
    unsubscribe = subscribeAuthSessionExpired(listener);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(expiredResponse()))
    );

    await expect(openSse(sseEndpoint(), { input: {}, context: { traceId: TRACE_ID } })).rejects.toMatchObject(
      { errorCode: "auth.session_expired" }
    );
    expect(listener).toHaveBeenCalledTimes(1);

    await expect(
      requestJson(endpoint("/api/v1/auth/me"), {
        input: {},
        context: { traceId: TRACE_ID }
      })
    ).rejects.toMatchObject({ errorCode: "auth.session_expired" });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("同一 realm 重复注册 session owner fail loud，注销后可重新建立", () => {
    unsubscribe = subscribeAuthSessionExpired(() => Promise.resolve());
    expect(() => subscribeAuthSessionExpired(() => Promise.resolve())).toThrow(AuthSessionEventContractError);
    unsubscribe();
    unsubscribe = subscribeAuthSessionExpired(() => Promise.resolve());
  });

  it("真实 requestJson 401 等 Auth controller 完成 client 轮换后才拒绝旧 query", async () => {
    const coordinator = getDefaultAuthEpochCoordinator();
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const gateway: AuthFeatureGateway = {
      readCurrent: () => Promise.resolve(SESSION),
      login: () => Promise.resolve(),
      logout: () => Promise.resolve(),
      reconcile: () =>
        Promise.reject(
          new ApiError({
            errorCode: "auth.session_expired",
            params: {},
            httpStatus: 401,
            requestId: REQUEST_ID,
            traceId: TRACE_ID
          })
        )
    };
    const controller = createAuthSessionController({
      coordinator,
      queryClientOwner: owner,
      cleanup: createAuthTransitionCleanupPipeline(owner),
      gateway,
      createTraceId: () => TRACE_ID,
      reload: vi.fn()
    });
    await controller.start();
    const retired = owner.getSnapshot().client;
    retired.setQueryData(qk.projects(), [{ title: "旧 session" }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(expiredResponse()))
    );

    try {
      await expect(
        requestJson(endpoint("/api/v1/projects"), {
          input: {},
          context: { traceId: TRACE_ID }
        })
      ).rejects.toMatchObject({ errorCode: "auth.session_expired" });

      expect(controller.getSnapshot()).toMatchObject({
        kind: "anonymous",
        reason: "session_expired"
      });
      expect(owner.getSnapshot().generation).toBe(1);
      expect(owner.getSnapshot().client.getQueryData(qk.projects())).toBeUndefined();
    } finally {
      await controller.dispose();
      owner.getSnapshot().client.clear();
    }
  });
});
