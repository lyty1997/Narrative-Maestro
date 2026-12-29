/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现认证边界中间件及其请求安全边界。
 */

/**
 * auth-boundary middleware（管线第二段，§4.1 / §1.3a）：只挂 /api/v1/*。
 *
 * 读 session cookie → authService.resolveSession（查 sessions 表 + ensureDefaultTenant）→ 把
 * sessionUser / sessionTenant / TenantContext 挂到 c，供后续 handler 与业务 service 使用。
 * 无 cookie / 无效 / 过期 / session 指向已删 user → auth.session_expired（401）。业务 handler 不再重复验 session。
 */
import { getCookie } from "hono/cookie";

import { createMiddleware } from "hono/factory";
import type { MiddlewareHandler } from "hono";

import type { AuthService } from "@narrative-maestro/core";

import type { AppConfig } from "../config/env.ts";
import type { WebBinding } from "../cli/web-channel.ts";
import { AppError } from "../lib/app-error.ts";
import type { AppEnv } from "../types.ts";

// 用户升级时浏览器可能仍有同名开发 Cookie。登录判断、鉴权和退出必须使用同一入口。
export function matchesSessionEntry(token: string, config: Readonly<AppConfig>, bound: boolean) {
  if (bound) return token.startsWith("wm.");
  if (config.selfHostedOrigin) return token.startsWith("or.");
  return !token.startsWith("or.") && !token.startsWith("wm.");
}

// 已登录请求的准入和持续交付必须复核同一个登录，不按账号寻找其他可用会话。
export async function requireAuthorSession(auth: AuthService, token: string, binding?: WebBinding) {
  const resolved = await auth.resolveSession(token);
  if (
    resolved === null ||
    (binding && (binding.account !== resolved.user.id || binding.tenant !== resolved.tenant.id))
  ) {
    throw new AppError("auth.session_expired", { logMessage: "session 无效 / 过期 / user 不存在" });
  }
  return resolved;
}

export function authBoundary(
  authService: AuthService,
  config: Readonly<AppConfig>
): MiddlewareHandler<AppEnv> {
  return createMiddleware<AppEnv>(async (c, next) => {
    const token = getCookie(c, config.session.cookieName);
    if (token === undefined || token.length === 0) {
      throw new AppError("auth.session_expired", { logMessage: "缺少 session cookie" });
    }
    const binding = c.get("webBinding");
    if (!matchesSessionEntry(token, config, !!binding)) throw new AppError("auth.session_expired");
    if (!binding && config.selfHostedOrigin) {
      if (
        c.req.header("Sec-Fetch-Site") !== "same-origin" ||
        (c.req.method !== "GET" && c.req.header("Origin") !== config.selfHostedOrigin) ||
        (c.req.header("Origin") !== undefined && c.req.header("Origin") !== config.selfHostedOrigin)
      )
        throw new AppError("auth.csrf_invalid");
    }
    const resolved = await requireAuthorSession(authService, token, binding);
    c.set("sessionUser", resolved.user);
    c.set("sessionTenant", resolved.tenant);
    // TenantContext 由 owner tenant + user 派生；业务 service 据此设 RLS app.tenant_id / app.user_id。
    // userName 透传 session user 显示名（A.11 publish 的 git commit author 用；null 表示用户未设名）。
    c.set("tenantContext", {
      tenantId: resolved.tenant.id,
      userId: resolved.user.id,
      userName: resolved.user.name
    });
    await next();
  });
}
