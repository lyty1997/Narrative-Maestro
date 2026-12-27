/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现全局错误处理中间件及其请求安全边界。
 */

/**
 * 全局 onError（管线最后一道，§4.1）：把任何抛出的错误统一转成 ErrorResponse。
 * - AppError → { error_code, params, request_id, trace_id }（ConflictError 额外带 current）+ 其 httpStatus；日志 api.request_failed。
 * - 非 AppError（未预期）→ system.unknown 500，数据库错误仅保留安全诊断。
 */
import type { Context } from "hono";

import { databaseErrorDiagnostic } from "@narrative-maestro/core";
import { ERROR_HTTP_STATUS } from "@narrative-maestro/shared";

import { AppError, ConflictError, ContentSafetyError, RateLimitError } from "../lib/app-error.ts";
import { isDomainError, translateDomainError } from "../lib/domain-error-translator.ts";
import { errorLogFields, logPath } from "../lib/logger.ts";
import { stringifyJsonWithFallback } from "../lib/stack-safe-json.ts";
import type { AppEnv } from "../types.ts";

// 统一 JSON 响应：status 为动态 number，用原生 Response 避开 Hono c.json 的字面量 status 类型约束（不用 as 断言）。
function jsonResponse(body: unknown, status: number): Response {
  return new Response(stringifyJsonWithFallback(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

export function onError(err: Error, c: Context<AppEnv>): Response {
  // request-context 是管线第一道，onError 捕获的错误都在其后，故 requestContext / logger 必已挂载。
  const rc = c.get("requestContext");
  const logger = c.get("logger");

  // 边界翻译（契约 §10）：core 的 DomainError（service 业务拒绝）在此归一化成等价 AppError，再走统一响应路径。
  // 放 onError 而非中间件：经 app.route() 挂载的子 app handler 抛错直达根 onError，不回传父中间件的 next()，
  // onError 才是「一定能收到」的边界。
  const normalized: Error = isDomainError(err) ? translateDomainError(err) : err;

  if (normalized instanceof AppError) {
    const database = databaseErrorDiagnostic(normalized);
    logger.error(
      {
        event: "api.request_failed",
        method: c.req.method,
        path: logPath(c.req.path),
        status: normalized.httpStatus,
        error_code: normalized.code,
        ...database
      },
      // message（人读）由 pino msg 参数承载，避免与结构化字段同名重复；缺 logMessage 时退化为 code。
      database === null ? (normalized.logMessage ?? normalized.code) : normalized.code
    );
    const response = jsonResponse(
      {
        error_code: normalized.code,
        params: normalized.params,
        // 409 冲突额外回带服务端当前值快照（§2.2a）。
        ...(normalized instanceof ConflictError ? { current: normalized.current } : {}),
        // 内容安全命中词只回给当前客户端作正文定位；logger 上方仅记 code/status，禁止带入此字段。
        ...(normalized instanceof ContentSafetyError
          ? {
              blocked_terms_truncated: normalized.blockedTermsTruncated,
              blocked_terms: normalized.blockedTerms
            }
          : {}),
        request_id: rc.requestId,
        trace_id: rc.traceId
      },
      normalized.httpStatus
    );
    if (normalized instanceof RateLimitError) {
      response.headers.set("Retry-After", String(normalized.retryAfter));
      response.headers.set("RateLimit-Limit", String(normalized.limit));
      response.headers.set("RateLimit-Remaining", String(normalized.remaining));
    }
    return response;
  }

  // 日志和响应均不序列化驱动异常本身。
  const status = ERROR_HTTP_STATUS["system.unknown"];
  logger.error(
    {
      event: "api.request_failed",
      method: c.req.method,
      path: logPath(c.req.path),
      status,
      error_code: "system.unknown",
      ...errorLogFields(err)
    },
    "请求执行失败"
  );
  return jsonResponse(
    { error_code: "system.unknown", params: {}, request_id: rc.requestId, trace_id: rc.traceId },
    status
  );
}
