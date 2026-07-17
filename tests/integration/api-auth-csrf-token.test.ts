/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证认证与 CSRF token 管线的 API 或外部适配集成边界。
 */

/**
 * #9 GET /api/auth/csrf token 签发幂等性契约（mock，不连 PG）：
 * 用真实 createAuthLifecycleRoutes + 假 authService 组测试 app，验证 read-or-mint——
 * 有 nm.csrf cookie 复用同 token、无则新建。防回归退回「每次轮换 token」导致多 tab / 在途写被 403。
 *
 * 覆盖：
 *   1) 无 cookie → 新建 token，且响应体 csrf_token == 下发的 nm.csrf cookie 值（双提交前提）
 *   2) 携带已有 cookie → 复用同一 token（幂等，不轮换），多 tab 收敛
 *   3) 空串 cookie → 视作缺失，重新签发非空 token（不把空串当合法 token 复用）
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import type { AuthService } from "@narrative-maestro/core";

import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { requestContext } from "../../apps/api/src/middleware/request-context.ts";
import { createAuthLifecycleRoutes } from "../../apps/api/src/routes/auth.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";

// /csrf 不触碰 authService；stub 全部拒绝，确保该端点确实没走认证逻辑。
const fakeAuthService: AuthService = {
  ensureDefaultTenant: () => Promise.reject(new Error("stub: not used")),
  startSession: () => Promise.reject(new Error("stub: not used")),
  resolveSession: () => Promise.reject(new Error("stub: not used")),
  endSession: () => Promise.reject(new Error("stub: not used"))
};

const config = loadAppConfig({ NODE_ENV: "test" });

function buildApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // requestContext 必挂：ok() 响应封套要读 c.var.requestContext 的 requestId/traceId，缺它会 500。
  app.use("*", requestContext);
  app.route("/api/auth", createAuthLifecycleRoutes({ authService: fakeAuthService, config }));
  return app;
}

// 从响应的 Set-Cookie 头里取出 nm.csrf 的值（服务端下发的 cookie 值，即双提交比对基准）。
function readCsrfCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie, "响应应下发 Set-Cookie").not.toBeNull();
  const matched = /nm\.csrf=([^;]+)/.exec(setCookie ?? "");
  expect(matched, "Set-Cookie 应含 nm.csrf").not.toBeNull();
  return matched?.[1] ?? "";
}

describe("#9 GET /api/auth/csrf 幂等签发", () => {
  it("无 cookie → 新建 token，且响应体 csrf_token == 下发的 cookie 值", async () => {
    const res = await buildApp().request("/api/auth/csrf");
    expect(res.status).toBe(200);
    const cookieToken = readCsrfCookie(res);
    expect(cookieToken.length).toBeGreaterThan(0);
    // 响应体回传的 token 必须与 cookie 同值——前端据体内 token 填 header，双提交才能匹配 cookie。
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: { csrf_token: cookieToken } });
  });

  it("携带已有 cookie → 复用同一 token（幂等，不轮换）", async () => {
    const app = buildApp();
    const first = await app.request("/api/auth/csrf");
    const token1 = readCsrfCookie(first);

    // 第二次带上第一次的 cookie：应原样复用，不生成新 token（模拟第二个 tab / 重复拉取）。
    const second = await app.request("/api/auth/csrf", { headers: { Cookie: `nm.csrf=${token1}` } });
    expect(second.status).toBe(200);
    expect(readCsrfCookie(second)).toBe(token1);
    const body: unknown = await second.json();
    expect(body).toMatchObject({ data: { csrf_token: token1 } });
  });

  it("空串 cookie → 视作缺失，重新签发非空 token", async () => {
    const res = await buildApp().request("/api/auth/csrf", { headers: { Cookie: "nm.csrf=" } });
    expect(res.status).toBe(200);
    const cookieToken = readCsrfCookie(res);
    expect(cookieToken.length).toBeGreaterThan(0);
  });
});
