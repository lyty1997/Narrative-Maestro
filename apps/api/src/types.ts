/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 API 层共享依赖、上下文与应用类型。
 */

/**
 * apps/api 的 Hono 环境类型（HTTP 边界对象，传输相关）。
 *
 * RequestContext 不在此重复定义：它是 core 契约 §3.1 的跨层类型（service 写方法签名也消费它），
 * 由 core 单点拥有；apps/api 直接复用并 re-export，避免两份同名类型分叉——曾经 apps/api 用
 * startedAt: number、core 用 startedAt: Date，A.08 接线把 c.var 传进 service 时会撞类型。
 */
import type { HttpBindings, Http2Bindings } from "@hono/node-server";
import type { RequestContext, TenantContext, TenantRecord, UserRecord } from "@narrative-maestro/core";

import type { WebBinding } from "./cli/web-channel.ts";
import type { AppLogger } from "./lib/logger.ts";

// 复用 core 的 RequestContext（§3.1 / m1-api-contract §3.2），供本包 middleware 等模块从这里导入。
export type { RequestContext };

// Hono 泛型环境：c.get("requestContext") / c.get("logger") 由此获得强类型，无需 as 断言。
export interface AppEnv {
  Bindings: Partial<HttpBindings | Http2Bindings>;
  Variables: {
    webBinding?: WebBinding;
    requestContext: RequestContext;
    logger: AppLogger;
    // 下列三项仅由 auth-boundary 在 /api/v1/* 上设置（其余路由不设）；只有过了 auth-boundary 的
    // /api/v1 handler 才读，故类型上声明为「已设」形态，由中间件保证运行时一定先于 handler 设好。
    tenantContext: TenantContext; // 业务 service 调用所需（RLS 上下文来源）
    sessionUser: UserRecord; // /api/v1/auth/me 用（name/email/image/timezone）
    sessionTenant: TenantRecord; // /api/v1/auth/me 用（tenant name/plan）
  };
}
