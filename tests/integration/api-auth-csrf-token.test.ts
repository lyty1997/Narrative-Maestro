/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证认证与 CSRF token 管线的 API 或外部适配集成边界。
 */

/**
 * #9/#92 CSRF token 生命周期契约（mock，不连 PG）：
 * 用真实 createAuthLifecycleRoutes / csrfProtection + 假 authService 组测试 app，验证同一登录 epoch
 * read-or-mint，成功登录强制轮换，logout 双清。防回归到「每次 GET 都轮换」或跨登录复用旧 token。
 *
 * 覆盖：
 *   1) 无 cookie → 新建 token，且响应体 csrf_token == 下发的 nm.csrf cookie 值（双提交前提）
 *   2) 携带已有 cookie → 复用同一 token（幂等，不轮换），多 tab 收敛
 *   3) 空串 cookie → 视作缺失，重新签发非空 token（不把空串当合法 token 复用）
 *   4) 成功登录轮换；失败登录不改 cookie；logout 有无 session 均双清
 *   5) 共享终端 A logout → B login 后，A 的旧 token 无法通过 B epoch 的 CSRF 校验
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import type { AuthService, AuthSession, TenantRecord, UserRecord } from "@narrative-maestro/core";
import { CONFLICT_ERROR_CODES, ERROR_HTTP_STATUS } from "@narrative-maestro/shared";

import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { csrfProtection } from "../../apps/api/src/middleware/csrf.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { requestContext } from "../../apps/api/src/middleware/request-context.ts";
import { createAuthLifecycleRoutes } from "../../apps/api/src/routes/auth.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";

const DEV_EMAIL = "dev@test.local";
const DEV_PASSWORD = "devpass-123";
const config = loadAppConfig({
  NODE_ENV: "test",
  AUTH_DEV_CREDENTIALS_ENABLED: "true",
  DEV_AUTH_EMAIL: DEV_EMAIL,
  DEV_AUTH_PASSWORD: DEV_PASSWORD,
  DEV_AUTH_NAME: "开发者"
});
const productionConfig = loadAppConfig({ NODE_ENV: "production" });

interface FakeAuthOptions {
  readonly sessions?: readonly AuthSession[];
  readonly endedTokens?: string[];
  readonly activeSessionTokens?: readonly string[];
  readonly startedSessions?: string[];
}

const ACTIVE_USER: UserRecord = {
  id: "00000000-0000-7000-8000-000000000001",
  name: "已登录用户",
  email: DEV_EMAIL,
  emailVerified: null,
  image: null,
  timezone: "Asia/Shanghai",
  createdAt: new Date(0),
  updatedAt: new Date(0)
};
const ACTIVE_TENANT: TenantRecord = {
  id: "00000000-0000-7000-8000-000000000010",
  name: "已登录工作区",
  ownerUserId: ACTIVE_USER.id,
  plan: "free",
  createdAt: new Date(0)
};

function createFakeAuthService(options: Readonly<FakeAuthOptions> = {}): AuthService {
  let nextSession = 0;
  return {
    ensureDefaultTenant: () => Promise.reject(new Error("stub: not used")),
    startSession: () => {
      const session = options.sessions?.[nextSession];
      nextSession += 1;
      if (session !== undefined) {
        options.startedSessions?.push(session.sessionToken);
      }
      return session === undefined
        ? Promise.reject(new Error("stub: unexpected startSession"))
        : Promise.resolve(session);
    },
    resolveSession: (token) =>
      Promise.resolve(
        options.activeSessionTokens?.includes(token) === true
          ? { user: ACTIVE_USER, tenant: ACTIVE_TENANT }
          : null
      ),
    endSession: (token) => {
      options.endedTokens?.push(token);
      return Promise.resolve();
    }
  };
}

function buildApp(authService: AuthService = createFakeAuthService(), appConfig = config): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // requestContext 必挂：ok() 响应封套要读 c.var.requestContext 的 requestId/traceId，缺它会 500。
  app.use("*", requestContext);
  app.route("/api/auth", createAuthLifecycleRoutes({ authService, config: appConfig }));
  // 仅供生命周期回归验证旧/新 token：真实 csrfProtection，省略与本测试无关的 auth-boundary。
  app.use("/api/v1/*", csrfProtection(appConfig));
  app.post("/api/v1/write-probe", (c) => c.json({ ok: true }));
  app.onError(onError);
  return app;
}

function readSetCookie(res: Response, name: string): string {
  const setCookie = res.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
  expect(setCookie, `Set-Cookie 应含 ${name}`).toBeDefined();
  return setCookie ?? "";
}

function readCookieValue(res: Response, name: string): string {
  const value = readSetCookie(res, name)
    .slice(name.length + 1)
    .split(";")[0];
  expect(value, `${name} cookie 值不应为空`).toBeDefined();
  return value ?? "";
}

// 服务端下发的 nm.csrf cookie 值，即双提交比对基准。
function readCsrfCookie(res: Response): string {
  return readCookieValue(res, config.session.csrfCookieName);
}

function authSession(sessionToken: string, userId: string): AuthSession {
  return { sessionToken, userId, expires: new Date("2030-01-01T00:00:00.000Z") };
}

function loginRequest(app: Hono<AppEnv>, cookie?: string): Response | Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie !== undefined) {
    headers["Cookie"] = cookie;
  }
  return app.request("/api/auth/dev-login", {
    method: "POST",
    headers,
    body: JSON.stringify({ email: DEV_EMAIL, password: DEV_PASSWORD })
  });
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

  it("携带已有 cookie → 只在 body 复用 token，不重发迟到 Set-Cookie", async () => {
    const app = buildApp();
    const first = await app.request("/api/auth/csrf");
    const token1 = readCsrfCookie(first);

    // 第二次带上第一次的 cookie：应原样复用，不生成新 token（模拟第二个 tab / 重复拉取）。
    const second = await app.request("/api/auth/csrf", { headers: { Cookie: `nm.csrf=${token1}` } });
    expect(second.status).toBe(200);
    expect(second.headers.getSetCookie()).toHaveLength(0);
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

describe("#92 CSRF token 绑定登录生命周期", () => {
  it("无效旧 session 允许成功登录，并无条件轮换旧 token", async () => {
    const service = createFakeAuthService({ sessions: [authSession("session-a", "user-a")] });
    const res = await loginRequest(buildApp(service), "nm.session=old-session; nm.csrf=csrf-known-by-a");

    expect(res.status).toBe(200);
    expect(readCookieValue(res, config.session.cookieName)).toBe("session-a");
    const csrf = readCsrfCookie(res);
    expect(csrf).not.toBe("csrf-known-by-a");
    expect(csrf.length).toBeGreaterThan(0);
    for (const name of [config.session.cookieName, config.session.csrfCookieName]) {
      const cookie = readSetCookie(res, name);
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
    }
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: { user_id: "user-a" } });
    expect(JSON.stringify(body)).not.toContain("csrf_token");
  });

  it("有效 session 存在时拒绝 dev-login 热切换，零 startSession / Set-Cookie", async () => {
    const startedSessions: string[] = [];
    const service = createFakeAuthService({
      sessions: [authSession("must-not-start", "user-b")],
      activeSessionTokens: ["session-a"],
      startedSessions
    });
    const res = await loginRequest(buildApp(service), "nm.session=session-a; nm.csrf=csrf-known-by-a");

    expect(res.status).toBe(409);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "auth.session_already_active", params: {} });
    expect(JSON.stringify(body)).not.toContain("current");
    expect(startedSessions).toEqual([]);
    expect(res.headers.getSetCookie()).toHaveLength(0);
    expect(ERROR_HTTP_STATUS["auth.session_already_active"]).toBe(409);
    expect(CONFLICT_ERROR_CODES).not.toContain("auth.session_already_active");
  });

  it("失败登录不改变已有 session/CSRF cookie", async () => {
    const res = await buildApp().request("/api/auth/dev-login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Cookie: "nm.session=existing-session; nm.csrf=existing-csrf"
      },
      body: JSON.stringify({ email: DEV_EMAIL, password: "wrong" })
    });

    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toHaveLength(0);
  });

  it("logout 结束服务端 session，并用一致 cookie 姿态同时过期 session 与 CSRF", async () => {
    const endedTokens: string[] = [];
    const app = buildApp(createFakeAuthService({ endedTokens }));
    const res = await app.request("/api/auth/logout", {
      method: "POST",
      headers: { Cookie: "nm.session=session-a; nm.csrf=csrf-a" }
    });

    expect(res.status).toBe(200);
    expect(endedTokens).toEqual(["session-a"]);
    for (const name of [config.session.cookieName, config.session.csrfCookieName]) {
      const cookie = readSetCookie(res, name);
      expect(cookie).toContain(`${name}=;`);
      expect(cookie).toContain("Max-Age=0");
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
    }
  });

  it("缺少 session 的重复 logout 仍幂等双清，且不调用 endSession", async () => {
    const endedTokens: string[] = [];
    const res = await buildApp(createFakeAuthService({ endedTokens })).request("/api/auth/logout", {
      method: "POST",
      headers: { Cookie: "nm.csrf=stale-csrf" }
    });

    expect(res.status).toBe(200);
    expect(endedTokens).toEqual([]);
    expect(readSetCookie(res, config.session.cookieName)).toContain("Max-Age=0");
    expect(readSetCookie(res, config.session.csrfCookieName)).toContain("Max-Age=0");
  });

  it("生产环境 logout 双清保留 Secure 姿态", async () => {
    const res = await buildApp(createFakeAuthService(), productionConfig).request("/api/auth/logout", {
      method: "POST"
    });

    expect(res.status).toBe(200);
    for (const name of [productionConfig.session.cookieName, productionConfig.session.csrfCookieName]) {
      expect(readSetCookie(res, name)).toContain("Secure");
    }
  });

  it("共享终端 A logout → B login 后，A 的旧 token 无法保护 B 的写请求", async () => {
    const endedTokens: string[] = [];
    const service = createFakeAuthService({
      sessions: [authSession("session-a", "user-a"), authSession("session-b", "user-b")],
      endedTokens
    });
    const app = buildApp(service);

    const loginA = await loginRequest(app);
    const csrfA = readCsrfCookie(loginA);
    const sessionA = readCookieValue(loginA, config.session.cookieName);
    const logoutA = await app.request("/api/auth/logout", {
      method: "POST",
      headers: { Cookie: `nm.session=${sessionA}; nm.csrf=${csrfA}` }
    });
    expect(logoutA.status).toBe(200);
    expect(endedTokens).toEqual(["session-a"]);

    // 即使 B 的登录请求仍携带共享浏览器里的旧 CSRF cookie，也必须覆盖为全新 token。
    const loginB = await loginRequest(app, `nm.csrf=${csrfA}`);
    const csrfB = readCsrfCookie(loginB);
    const sessionB = readCookieValue(loginB, config.session.cookieName);
    expect(sessionB).toBe("session-b");
    expect(csrfB).not.toBe(csrfA);

    const readBack = await app.request("/api/auth/csrf", { headers: { Cookie: `nm.csrf=${csrfB}` } });
    expect(readBack.status).toBe(200);
    expect(readBack.headers.getSetCookie()).toHaveLength(0);
    expect(await readBack.json()).toMatchObject({ data: { csrf_token: csrfB } });

    const oldTokenWrite = await app.request("/api/v1/write-probe", {
      method: "POST",
      headers: {
        Cookie: `nm.session=${sessionB}; nm.csrf=${csrfB}`,
        "X-CSRF-Token": csrfA
      }
    });
    expect(oldTokenWrite.status).toBe(403);
    expect(await oldTokenWrite.json()).toMatchObject({ error_code: "auth.csrf_invalid" });

    const currentTokenWrite = await app.request("/api/v1/write-probe", {
      method: "POST",
      headers: {
        Cookie: `nm.session=${sessionB}; nm.csrf=${csrfB}`,
        "X-CSRF-Token": csrfB
      }
    });
    expect(currentTokenWrite.status).toBe(200);
  });
});
