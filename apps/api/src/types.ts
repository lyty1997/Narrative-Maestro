/**
 * apps/api 的 Hono 环境类型（HTTP 边界对象，传输相关——刻意不放 core，core 是传输无关层）。
 */
import type { TenantContext, TenantRecord, UserRecord } from "@narrative-maestro/core";

import type { AppLogger } from "./lib/logger.ts";

// 每个 HTTP 请求一个；由 request-context middleware 生成并挂到 c（契约 §3.1 / m1-api-contract §3.2）。
export interface RequestContext {
  requestId: string; // 后端生成，单次 HTTP 请求唯一
  traceId: string; // 前端 X-Trace-Id 优先、后端兜底；一次用户操作链路（API + SSE + Agent + LLM）复用
  startedAt: number; // Date.now() 毫秒，用于算 duration_ms
}

// Hono 泛型环境：c.get("requestContext") / c.get("logger") 由此获得强类型，无需 as 断言。
export interface AppEnv {
  Variables: {
    requestContext: RequestContext;
    logger: AppLogger;
    // 下列三项仅由 auth-boundary 在 /api/v1/* 上设置（其余路由不设）；只有过了 auth-boundary 的
    // /api/v1 handler 才读，故类型上声明为「已设」形态，由中间件保证运行时一定先于 handler 设好。
    tenantContext: TenantContext; // 业务 service 调用所需（RLS 上下文来源）
    sessionUser: UserRecord; // /api/v1/auth/me 用（name/email/image/timezone）
    sessionTenant: TenantRecord; // /api/v1/auth/me 用（tenant name/plan）
  };
}
