/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现CSRF 防护中间件及其请求安全边界。
 */

/**
 * CSRF middleware（双提交 cookie 模式，§1.3a）：只挂 /api/v1/*。
 *
 * GET / HEAD / OPTIONS 是安全方法（无副作用），跳过；其余方法校验 X-CSRF-Token header 与 nm.csrf cookie 相等。
 * 攻击者跨站发请求时浏览器会自动带上 cookie，但读不到 HttpOnly cookie 的 token、也无法设置匹配 header，故被拦。
 * 缺失 / 不匹配 → auth.csrf_invalid（403）。
 */
import { timingSafeEqual } from "node:crypto";

import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import type { MiddlewareHandler } from "hono";

import type { AppConfig } from "../config/env.ts";
import { AppError } from "../lib/app-error.ts";
import type { AppEnv } from "../types.ts";

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

// 常数时间字符串比较（#42，纵深防御）：裸 `header !== cookie` 会按字符短路早退，理论上可经响应时序泄漏
// 「已匹配前缀长度」。timingSafeEqual 对等长 buffer 做常数时间比较；它要求两 buffer 等长、否则抛错，
// 故先判长度：长度不同直接判不匹配。token 是定长 base64url（32 字节→43 字符），长度非机密，此处泄漏长度无碍。
function timingSafeStrEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    return false;
  }
  return timingSafeEqual(ab, bb);
}

export function csrfProtection(config: Readonly<AppConfig>): MiddlewareHandler<AppEnv> {
  return createMiddleware<AppEnv>(async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) {
      await next();
      return;
    }
    const header = c.req.header("X-CSRF-Token");
    const cookie = getCookie(c, config.session.csrfCookieName);
    if (header === undefined || cookie === undefined || !timingSafeStrEqual(header, cookie)) {
      throw new AppError("auth.csrf_invalid", { logMessage: "X-CSRF-Token 缺失或与 cookie 不匹配" });
    }
    await next();
  });
}
