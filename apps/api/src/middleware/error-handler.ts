/**
 * 全局 onError（管线最后一道，§4.1）：把任何抛出的错误统一转成 ErrorResponse。
 * - AppError → { error_code, params, request_id, trace_id }（ConflictError 额外带 current）+ 其 httpStatus；日志 api.request_failed。
 * - 非 AppError（未预期）→ system.unknown 500，日志记完整 error + stack，响应体**不泄露内部**。
 */
import type { Context } from "hono";

import { ERROR_HTTP_STATUS } from "@narrative-maestro/shared";

import { AppError, ConflictError } from "../lib/app-error.ts";
import type { AppEnv } from "../types.ts";

// 统一 JSON 响应：status 为动态 number，用原生 Response 避开 Hono c.json 的字面量 status 类型约束（不用 as 断言）。
function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

export function onError(err: Error, c: Context<AppEnv>): Response {
  // request-context 是管线第一道，onError 捕获的错误都在其后，故 requestContext / logger 必已挂载。
  const rc = c.get("requestContext");
  const logger = c.get("logger");

  if (err instanceof AppError) {
    logger.error(
      {
        event: "api.request_failed",
        method: c.req.method,
        path: c.req.path,
        status: err.httpStatus,
        error_code: err.code
      },
      // message（人读）由 pino msg 参数承载，避免与结构化字段同名重复；缺 logMessage 时退化为 code。
      err.logMessage ?? err.code
    );
    return jsonResponse(
      {
        error_code: err.code,
        params: err.params,
        // 409 冲突额外回带服务端当前值快照（§2.2a）。
        ...(err instanceof ConflictError ? { current: err.current } : {}),
        request_id: rc.requestId,
        trace_id: rc.traceId
      },
      err.httpStatus
    );
  }

  // 未预期错误：完整记日志（含 stack）供排障，响应只暴露 system.unknown，绝不把内部细节给前端。
  const status = ERROR_HTTP_STATUS["system.unknown"];
  logger.error(
    {
      event: "api.request_failed",
      method: c.req.method,
      path: c.req.path,
      status,
      error_code: "system.unknown",
      stack: err.stack
    },
    // 未预期错误的人读 message 用原始 err.message（仅落日志，不进响应）。
    err.message
  );
  return jsonResponse(
    { error_code: "system.unknown", params: {}, request_id: rc.requestId, trace_id: rc.traceId },
    status
  );
}
