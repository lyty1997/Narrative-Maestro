/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义认证 API 路由、输入校验与响应映射。
 */

/**
 * Auth 路由（方案甲，§1.3a / §7.1）。
 * - /api/auth/*（lifecycle，不经 auth-boundary，登录前无 session）：dev-login / logout / csrf。
 * - /api/v1/auth/me（经 auth-boundary，读 c.var 已挂的 user/tenant）：返回 AuthMeResponse。
 */
import { createHash, randomBytes } from "node:crypto";
import { OriginActivateSchema, OriginLoginSchema, OriginRegisterSchema } from "@narrative-maestro/shared";
import { webAuthorInput, type ValkeyClient } from "@narrative-maestro/core";

import { consume } from "./cli-preview.ts";
import { matchesSessionEntry, webEntry } from "../middleware/auth-boundary.ts";

import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";

import type { AuthService, AuthSession } from "@narrative-maestro/core";
import type { AuthMeResponse } from "@narrative-maestro/shared";

import type { AppConfig } from "../config/env.ts";
import { AppError, RateLimitError } from "../lib/app-error.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok } from "../lib/response.ts";
import type { AppEnv } from "../types.ts";

// dev-login 入站：email + password（严格，拒未知字段，防夹带 tenant_id 之类）。
const DevLoginSchema = z.object({ email: z.email(), password: z.string().min(1) }).strict();

// session cookie：HttpOnly + SameSite=Lax + 生产 Secure；maxAge 与 session TTL 对齐。
function setSessionCookie(
  c: Parameters<typeof setCookie>[0],
  config: Readonly<AppConfig>,
  session: AuthSession
): void {
  setCookie(c, config.session.cookieName, session.sessionToken, {
    httpOnly: true,
    sameSite: "Lax",
    secure: config.session.secure,
    path: "/",
    maxAge: Math.floor(config.session.ttlMs / 1000)
  });
}

// csrf cookie：同样 HttpOnly（双提交里前端从响应体而非 cookie 读 token）。
function setCsrfCookie(c: Parameters<typeof setCookie>[0], config: Readonly<AppConfig>, token: string): void {
  setCookie(c, config.session.csrfCookieName, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: config.session.secure,
    path: "/",
    maxAge: Math.floor(config.session.ttlMs / 1000)
  });
}

function mintCsrfToken(): string {
  return randomBytes(32).toString("base64url");
}

// logout 删除 cookie 时复用签发姿态，避免同名 cookie 因 Path / Secure 等属性不一致而残留。
function deleteAuthCookie(
  c: Parameters<typeof deleteCookie>[0],
  config: Readonly<AppConfig>,
  cookieName: string
): void {
  deleteCookie(c, cookieName, {
    httpOnly: true,
    sameSite: "Lax",
    secure: config.session.secure,
    path: "/"
  });
}

export interface AuthRouteDeps {
  readonly authService: AuthService;
  readonly valkeyClient?: Pick<ValkeyClient, "eval">;
  readonly config: Readonly<AppConfig>;
}

// 挂在 /api/auth：登录 / 登出 / 取 CSRF token（均不经 auth-boundary）。
export function createAuthLifecycleRoutes(deps: Readonly<AuthRouteDeps>): Hono<AppEnv> {
  const { authService, config } = deps;
  const routes = new Hono<AppEnv>();

  const origin = config.selfHostedOrigin;
  if (origin) {
    routes.use("*", async (c, next) => {
      if (
        !c.get("webBinding") &&
        (c.req.header("Sec-Fetch-Site") !== "same-origin" ||
          ((c.req.method !== "GET" || c.req.header("Origin") !== undefined) &&
            c.req.header("Origin") !== origin))
      )
        throw new AppError("auth.csrf_invalid");
      await next();
    });
    for (const [path, schema] of [
      ["/register", OriginRegisterSchema],
      ["/origin-activate", OriginActivateSchema],
      ["/origin-login", OriginLoginSchema]
    ] as const) {
      routes.post(path, async (c) => {
        if (c.get("webBinding") || !authService.startOriginSession || !deps.valkeyClient) return c.notFound();
        if (
          new URL(c.req.url).search ||
          c.req.header("Idempotency-Key") !== undefined ||
          c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
        )
          throw new AppError("request.validation_failed");
        const token = getCookie(c, config.session.cookieName);
        if (token && matchesSessionEntry(token, config, false) && (await authService.resolveSession(token)))
          throw new AppError("auth.session_already_active");
        const limiter = deps.valkeyClient;
        // 只接收固定回环站点。请求方无法借助转发头选择限流桶。
        const debit = async (key: string): Promise<void> => {
          const result = await limiter.eval(consume, ["rl:origin:" + key], ["5", String(5 / 60)]);
          const [, retry] = z.tuple([z.int().nonnegative(), z.int().nonnegative()]).parse(result);
          if (retry > 0) throw new RateLimitError(5, 0, retry);
        };
        await debit("site:" + origin);
        const input = await parseJsonBody(c, schema, { strictUtf8: true });
        await debit("user:" + createHash("sha256").update(input.email.toLowerCase()).digest("hex"));
        const session = await authService.startOriginSession(input, config.authorSetupAdmin);
        if (!session) {
          c.get("logger").warn({ event: "auth.login_failed", method: path }, "原站认证失败");
          throw new AppError(path === "/register" ? "auth.invite_invalid" : "auth.session_expired");
        }
        c.get("logger").info(
          { event: "auth.login_succeeded", method: path, account: session.userId },
          "原站认证成功"
        );
        setSessionCookie(c, config, session);
        setCsrfCookie(c, config, mintCsrfToken());
        return ok(c, { user_id: session.userId });
      });
    }
  }

  routes.post("/login", async (c) => {
    const owner = c.get("webBinding");
    if (!owner || !authService.startWebSession || !deps.valkeyClient) return c.notFound();
    if (getCookie(c, config.session.cookieName)) throw new AppError("auth.session_already_active");
    const limiter = deps.valkeyClient;
    const entry = webEntry(c);
    // 只允许取消准入等待。两项限流各扣一次，均收尾才退还核验名额。建会话事务始终在其外。
    const input = await entry.admit(async () => {
      const attempts = await Promise.allSettled(
        ["device:" + owner.device, "user:" + owner.account].map(async (key) => {
          const result = await limiter.eval(consume, ["rl:web-author:" + key], ["5", String(5 / 60)]);
          return z.tuple([z.int().nonnegative(), z.int().nonnegative()]).parse(result)[1];
        })
      );
      entry.signal.throwIfAborted();
      const retry = Math.max(
        ...attempts.map((attempt) => {
          if (attempt.status === "rejected") throw attempt.reason;
          return attempt.value;
        })
      );
      if (retry > 0) throw new RateLimitError(5, 0, retry);
      return parseJsonBody(c, webAuthorInput, { strictUtf8: true });
    });
    entry.signal.throwIfAborted();
    const session = await authService.startWebSession(owner, input);
    if (!session) throw new AppError("auth.session_expired");
    setSessionCookie(c, config, session);
    setCsrfCookie(c, config, mintCsrfToken());
    return ok(c, { user_id: session.userId });
  });

  routes.post("/dev-login", async (c) => {
    if (!config.devCredentials.enabled) {
      throw new AppError("auth.dev_provider_disabled", { logMessage: "dev 登录未启用（生产或未配开关）" });
    }
    const existingSessionToken = getCookie(c, config.session.cookieName);
    if (
      existingSessionToken !== undefined &&
      existingSessionToken.length > 0 &&
      matchesSessionEntry(existingSessionToken, config, false) &&
      (await authService.resolveSession(existingSessionToken)) !== null
    ) {
      // M1 不做账号热切换：必须先全局 logout，不能让旧 tab 的 operation 跨身份继承。
      throw new AppError("auth.session_already_active", {
        logMessage: "有效 session 存在，dev-login 拒绝原地替换账号"
      });
    }
    const creds = config.devCredentials; // 收窄为 enabled 分支：email/password/name 必有
    const body = await parseJsonBody(c, DevLoginSchema);
    if (body.email !== creds.email || body.password !== creds.password) {
      // 错误码矩阵无「凭证错误」码，dev 误输按未认证处理（401）。
      throw new AppError("auth.session_expired", { logMessage: "dev 凭证不匹配" });
    }
    // #92：CSRF token 只在同一登录 epoch 内稳定。先生成新 token，再创建 session；只有 startSession
    // 成功后才在同一响应下发两枚 cookie，保证失败登录不触碰现有 cookie，成功登录绝不继承旧 token。
    const csrfToken = mintCsrfToken();
    const session = await authService.startSession({ email: creds.email, name: creds.name });
    setSessionCookie(c, config, session);
    setCsrfCookie(c, config, csrfToken);
    return ok(c, { user_id: session.userId });
  });

  routes.post("/logout", async (c) => {
    const token = getCookie(c, config.session.cookieName);
    if (token !== undefined && token.startsWith("wm.") !== !!c.get("webBinding"))
      throw new AppError("auth.session_expired");
    if (token !== undefined && matchesSessionEntry(token, config, !!c.get("webBinding"))) {
      await authService.endSession(token);
    }
    // 有无 session 都幂等双清：共享终端的下一位用户不得继承前一登录 epoch 的 CSRF token。
    deleteAuthCookie(c, config, config.session.cookieName);
    deleteAuthCookie(c, config, config.session.csrfCookieName);
    return ok(c, { ok: true });
  });

  routes.get("/csrf", (c) => {
    // #9：CSRF token 签发改 read-or-mint 幂等——已有 nm.csrf cookie 就复用（并原样回给前端），无则新建。
    // 原实现每次调用都 randomBytes 轮换 token 并覆盖 cookie：多 tab / React 重挂载只要再拉一次 /csrf，
    // 就把 cookie 轮成新值，令第一个 tab 在途写请求的 header（旧 token）与 cookie（新 token）不符
    // → csrfProtection 判不匹配 → 403 auth.csrf_invalid。幂等后多 tab 收敛到同一 token，双提交仍成立
    // （token 依旧不可被跨站读取 HttpOnly cookie 或设置匹配 header）。空串 cookie 视作缺失（重新签发）。
    const existing = getCookie(c, config.session.csrfCookieName);
    const token = existing !== undefined && existing.length > 0 ? existing : mintCsrfToken();
    // 复用分支不重发 Set-Cookie：旧 epoch 响应即使迟到，也不能覆盖 login 刚轮换的新 token。
    if (existing === undefined || existing.length === 0) {
      setCsrfCookie(c, config, token);
    }
    return ok(c, { csrf_token: token });
  });

  return routes;
}

// 挂在 /api/v1/auth：当前 user / tenant / features（auth-boundary 已把 user/tenant 挂到 c.var）。
export function createAuthMeRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get("/me", (c) => {
    const user = c.get("sessionUser");
    const tenant = c.get("sessionTenant");
    // M1 只有 owner membership、只有 free plan，故 role/plan 取字面量（与 AuthMeResponseSchema 对齐）。
    const body: AuthMeResponse = {
      user: { id: user.id, name: user.name, email: user.email, image: user.image, timezone: user.timezone },
      tenant: { id: tenant.id, name: tenant.name, role: "owner", plan: "free" },
      features: { graph_builder: false, stylist: false, import_analysis: false }
    };
    return ok(c, body);
  });

  return routes;
}
