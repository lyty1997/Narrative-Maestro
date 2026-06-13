/**
 * CSRF middleware（双提交 cookie 模式，§1.3a）：只挂 /api/v1/*。
 *
 * GET / HEAD / OPTIONS 是安全方法（无副作用），跳过；其余方法校验 X-CSRF-Token header 与 nm.csrf cookie 相等。
 * 攻击者跨站发请求时浏览器会自动带上 cookie，但读不到 HttpOnly cookie 的 token、也无法设置匹配 header，故被拦。
 * 缺失 / 不匹配 → auth.csrf_invalid（403）。
 */
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import type { MiddlewareHandler } from "hono";

import type { AppConfig } from "../config/env.ts";
import { AppError } from "../lib/app-error.ts";
import type { AppEnv } from "../types.ts";

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export function csrfProtection(config: Readonly<AppConfig>): MiddlewareHandler<AppEnv> {
  return createMiddleware<AppEnv>(async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) {
      await next();
      return;
    }
    const header = c.req.header("X-CSRF-Token");
    const cookie = getCookie(c, config.session.csrfCookieName);
    if (header === undefined || cookie === undefined || header !== cookie) {
      throw new AppError("auth.csrf_invalid", { logMessage: "X-CSRF-Token 缺失或与 cookie 不匹配" });
    }
    await next();
  });
}
