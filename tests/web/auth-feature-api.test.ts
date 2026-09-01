/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Auth feature endpoint 的路径、body、schema 与 transition capability 精确接线。
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getDefaultAuthEpochCoordinator,
  disposeDefaultAuthEpochCoordinator
} from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import {
  fetchCurrentAuthSession,
  reconcileCurrentAuthSession,
  submitDevLogin,
  submitLogout
} from "../../apps/web/src/features/auth/api.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000011";
const TRACE_ID = "018f0000-0000-7000-8000-000000000012";
const USER_ID = "018f0000-0000-7000-8000-000000000001";
const TENANT_ID = "018f0000-0000-7000-8000-000000000002";
const SESSION = {
  user: {
    id: USER_ID,
    name: "作者 A",
    email: "author@example.test",
    image: null,
    timezone: "Asia/Shanghai"
  },
  tenant: {
    id: TENANT_ID,
    name: "作者 A 的工作区",
    role: "owner",
    plan: "free"
  },
  features: { graph_builder: false, stylist: false, import_analysis: false }
} as const;

function success(data: unknown): Response {
  return new Response(JSON.stringify({ data, meta: { request_id: REQUEST_ID, trace_id: TRACE_ID } }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function expired(): Response {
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

function requestInputText(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
});

describe("Auth feature typed API", () => {
  it("login capability 只发一次 credentials POST，随后 auth/me 校验并提交 settled", async () => {
    const calls: { input: string; method: string; body: string | undefined }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          input: requestInputText(input),
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? init.body : undefined
        });
        return Promise.resolve(calls.length === 1 ? success({ user_id: USER_ID }) : success(SESSION));
      })
    );
    const coordinator = getDefaultAuthEpochCoordinator();
    await coordinator.start();

    await coordinator.runTransition("login", async (capability) => {
      await submitDevLogin(
        { email: "author@example.test", password: "dev-password" },
        { traceId: TRACE_ID },
        capability
      );
      const session = await reconcileCurrentAuthSession({ traceId: TRACE_ID }, capability);
      expect(session).toEqual(SESSION);
      capability.commitSettled();
    });

    expect(calls).toEqual([
      {
        input: "/api/auth/dev-login",
        method: "POST",
        body: JSON.stringify({ email: "author@example.test", password: "dev-password" })
      },
      { input: "/api/v1/auth/me", method: "GET", body: undefined }
    ]);
  });

  it("boot auth/me 走普通 settled query；logout capability 发空 body 且可由 401 对账", async () => {
    const calls: { input: string; method: string; hasBody: boolean }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          input: requestInputText(input),
          method: init?.method ?? "GET",
          hasBody: init?.body !== undefined
        });
        if (calls.length === 1) return Promise.resolve(success(SESSION));
        if (calls.length === 2) return Promise.resolve(success({ ok: true }));
        return Promise.resolve(expired());
      })
    );
    const coordinator = getDefaultAuthEpochCoordinator();
    await coordinator.start();
    await expect(fetchCurrentAuthSession({ traceId: TRACE_ID })).resolves.toEqual(SESSION);

    await coordinator.runTransition("logout", async (capability) => {
      await submitLogout({ traceId: TRACE_ID }, capability);
      await expect(reconcileCurrentAuthSession({ traceId: TRACE_ID }, capability)).rejects.toMatchObject({
        errorCode: "auth.session_expired"
      });
      capability.commitSettled();
    });

    expect(calls).toEqual([
      { input: "/api/v1/auth/me", method: "GET", hasBody: false },
      { input: "/api/auth/logout", method: "POST", hasBody: false },
      { input: "/api/v1/auth/me", method: "GET", hasBody: false }
    ]);
  });
});
