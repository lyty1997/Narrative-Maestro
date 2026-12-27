/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现请求上下文与追踪标识中间件及其请求安全边界。
 */

/**
 * request-context middleware（管线第一道，§4.1）：每请求生成 request_id（后端 UUIDv7）+
 * trace_id（X-Trace-Id header 优先、后端兜底）+ startedAt，挂到 c；创建带 request_id/trace_id 的
 * 请求级 logger child（c.get("logger")）。请求前后打 api.request_started / api.request_completed。
 */
import { createMiddleware } from "hono/factory";

import { createUuidV7, UuidSchema } from "@narrative-maestro/shared";

import { logPath, rootLogger } from "../lib/logger.ts";
import type { AppEnv, RequestContext } from "../types.ts";

// trace_id：前端经 X-Trace-Id 传入则复用（一次用户操作链路），否则后端兜底生成 UUIDv7。
const TRACE_HEADER = "X-Trace-Id";

export const requestContext = createMiddleware<AppEnv>(async (c, next) => {
  const requestId = createUuidV7();
  const incomingTrace = c.req.header(TRACE_HEADER);
  // SSE wire schema 要求 UUIDv7；不把任意外部 header 直接带入事件与 EventStore。
  const parsedTrace = UuidSchema.safeParse(incomingTrace);
  const traceId = parsedTrace.success ? parsedTrace.data : createUuidV7();
  // startedAt 用 Date（与 core RequestContext §3.1 一致）；算 duration_ms 时再取 getTime()。
  const ctx: RequestContext = { requestId, traceId, startedAt: new Date() };
  const logger = rootLogger.child({ request_id: requestId, trace_id: traceId });

  c.set("requestContext", ctx);
  c.set("logger", logger);

  const path = logPath(c.req.path);
  logger.info({ event: "api.request_started", method: c.req.method, path }, "request started");

  await next();

  logger.info(
    {
      event: "api.request_completed",
      method: c.req.method,
      path,
      status: c.res.status,
      duration_ms: Date.now() - ctx.startedAt.getTime()
    },
    "request completed"
  );
});
