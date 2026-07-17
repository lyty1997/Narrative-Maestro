/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证认证中间件的 API 或外部适配集成边界。
 */

/**
 * A.07甲 auth-boundary + CSRF 中间件契约自测（mock，不连 PG）：用真实中间件 + 假 authService 组测试 app，
 * 通过 Hono app.request() 验证未登录拦截、session 解析、CSRF 双提交校验。
 * （CSRF 需要非 GET /api/v1 写路由触发；A.08 业务写路由未落地前，这里用临时 /api/v1/ping POST 路由覆盖。）
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import type { AuthService, TenantRecord, UserRecord } from "@narrative-maestro/core";

import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { authBoundary } from "../../apps/api/src/middleware/auth-boundary.ts";
import { csrfProtection } from "../../apps/api/src/middleware/csrf.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { requestContext } from "../../apps/api/src/middleware/request-context.ts";
import { ok } from "../../apps/api/src/lib/response.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";

const fakeUser: UserRecord = {
  id: "00000000-0000-7000-8000-000000000001",
  name: "测试用户",
  email: "u@test.local",
  emailVerified: null,
  image: null,
  timezone: "Asia/Shanghai",
  createdAt: new Date(0),
  updatedAt: new Date(0)
};
const fakeTenant: TenantRecord = {
  id: "00000000-0000-7000-8000-000000000010",
  name: "测试工作区",
  ownerUserId: fakeUser.id,
  plan: "free",
  createdAt: new Date(0)
};

// 假 authService：token "good" 解析成功，其余 null；其它方法不该被中间件调到。
const fakeAuthService: AuthService = {
  ensureDefaultTenant: () => Promise.reject(new Error("stub: not used")),
  startSession: () => Promise.reject(new Error("stub: not used")),
  resolveSession: (token) =>
    Promise.resolve(token === "good" ? { user: fakeUser, tenant: fakeTenant } : null),
  endSession: () => Promise.resolve()
};

const config = loadAppConfig({ NODE_ENV: "test" });

function buildApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", requestContext);
  app.use("/api/v1/*", authBoundary(fakeAuthService, config));
  app.use("/api/v1/*", csrfProtection(config));
  app.get("/api/v1/ping", (c) => ok(c, { pong: true }));
  app.post("/api/v1/ping", (c) => ok(c, { pong: true }));
  app.onError(onError);
  return app;
}

describe("A.07甲 auth-boundary + CSRF 中间件", () => {
  it("无 session cookie → 401 auth.session_expired", async () => {
    const res = await buildApp().request("/api/v1/ping");
    expect(res.status).toBe(401);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "auth.session_expired" });
  });

  it("无效 session token → 401", async () => {
    const res = await buildApp().request("/api/v1/ping", { headers: { Cookie: "nm.session=bad" } });
    expect(res.status).toBe(401);
  });

  it("有效 session + GET（CSRF 跳过）→ 200", async () => {
    const res = await buildApp().request("/api/v1/ping", { headers: { Cookie: "nm.session=good" } });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: { pong: true } });
  });

  it("有效 session + POST 但缺 X-CSRF-Token → 403 auth.csrf_invalid", async () => {
    const res = await buildApp().request("/api/v1/ping", {
      method: "POST",
      headers: { Cookie: "nm.session=good" }
    });
    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "auth.csrf_invalid" });
  });

  it("有效 session + POST + 匹配的 CSRF（header == cookie）→ 200", async () => {
    const res = await buildApp().request("/api/v1/ping", {
      method: "POST",
      headers: { Cookie: "nm.session=good; nm.csrf=tok123", "X-CSRF-Token": "tok123" }
    });
    expect(res.status).toBe(200);
  });

  it("有效 session + POST + CSRF header 与 cookie 不一致 → 403", async () => {
    const res = await buildApp().request("/api/v1/ping", {
      method: "POST",
      headers: { Cookie: "nm.session=good; nm.csrf=tok123", "X-CSRF-Token": "tokMISMATCH" }
    });
    expect(res.status).toBe(403);
  });

  it("有效 session + POST + CSRF header 与 cookie 等长但不同 → 403（#42：走 timingSafeEqual 等长比较路径）", async () => {
    // 上一例 header/cookie 长度不同（timingSafeStrEqual 长度短路直接判不等）；此例特意等长，
    // 确保常数时间比较在等长时也能正确判不匹配（否则等长分支若被绕过会误放行）。
    const res = await buildApp().request("/api/v1/ping", {
      method: "POST",
      headers: { Cookie: "nm.session=good; nm.csrf=abcdef", "X-CSRF-Token": "abcdeX" }
    });
    expect(res.status).toBe(403);
  });
});
