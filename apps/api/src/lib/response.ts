/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供统一 API 成功与失败响应能力及其 API 层边界。
 */

/**
 * 成功响应封套（m1-api-contract §1.4）。meta 注入 request_id / trace_id，供前端链路追踪。
 * 失败响应不走这里——由 error-handler 的全局 onError 统一产出 ErrorResponse。
 */
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import {
  CONFLICT_ERROR_CODES,
  CONTENT_SAFETY_ERROR_CODES,
  ContentSafetyBlockedFailureBodySchema
} from "@narrative-maestro/shared";

import type { AppEnv } from "../types.ts";
import { stringifyJsonData, stringifyJsonWithFallback } from "./stack-safe-json.ts";

// 列表分页信息（§1.4）；cursor 不透明，前端原样回传，禁止解析 / 拼接。
export interface PageMeta {
  cursor: string | null;
  next_cursor: string | null;
  limit: number;
  has_more: boolean;
}

// 从请求上下文取 meta（request_id / trace_id）——request-context middleware 保证已挂载。
function buildMeta(c: Context<AppEnv>): { request_id: string; trace_id: string } {
  const rc = c.get("requestContext");
  return { request_id: rc.requestId, trace_id: rc.traceId };
}

// 普通对象成功响应：{ data, meta }。status 默认 200，创建类可传 201。
// data 用 unknown：本 helper 只把它序列化成 JSON，返回类型不携带 data 形状（具体 wire 类型由 handler 侧保证）。
export function ok(c: Context<AppEnv>, data: unknown, status: ContentfulStatusCode = 200): Response {
  const body = stringifyJsonWithFallback({ data, meta: buildMeta(c) });
  if (body === undefined) throw new TypeError("成功响应无法序列化");
  return c.body(body, status, { "content-type": "application/json" });
}

// 完整大纲树没有深度上限；在提交响应前无递归序列化，避免合法深树触发调用栈上限。
export function okDeepJson(c: Context<AppEnv>, data: unknown): Response {
  const body = stringifyJsonData({ data, meta: buildMeta(c) });
  return c.body(body, 200, { "content-type": "application/json; charset=UTF-8" });
}

// 列表成功响应：{ data, page, meta }（cursor 分页，§1.4）。
export function okList(c: Context<AppEnv>, items: readonly unknown[], page: Readonly<PageMeta>): Response {
  return okPage(c, items, page);
}
// 对话页还要携带会话版本和待答问题，不改变通用分页元数据。
export function okPage(
  c: Context<AppEnv>,
  data: unknown,
  page: Readonly<PageMeta>,
  extra?: { readonly active_grant_id: string | null }
): Response {
  const body = pageBody(c, data, page, extra);
  return c.body(body, 200, { "content-type": "application/json" });
}

export function pageBody(
  c: Context<AppEnv>,
  data: unknown,
  page: Readonly<PageMeta>,
  extra?: { readonly active_grant_id: string | null }
): string {
  const body = stringifyJsonWithFallback({ data, page, meta: { ...extra, ...buildMeta(c) } });
  if (body === undefined) throw new TypeError("列表响应无法序列化");
  return body;
}

// 动态 status 的成功响应：幂等重放命中时，status 是运行期从幂等表读出的 number（非字面量），
// 走不了 c.json 的 ContentfulStatusCode 字面量约束，故用原生 Response（同 onError 的处理），meta 仍注入当次请求。
export function okWithStatus(c: Context<AppEnv>, data: unknown, status: number): Response {
  return new Response(stringifyJsonWithFallback({ data, meta: buildMeta(c) }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

/**
 * 幂等重放响应分流：成功终态快照（2xx）→ data 成功封套；失败终态快照（非 2xx，普通错误为
 * {error_code, params}，ConflictErrorCode 另带 current）→
 * 错误封套（与 onError 同形 {error_code, params, request_id, trace_id} + 原 status）。
 *
 * 不分流的话，失败重放会被 okWithStatus 误包成 `{data:{error_code,...}}`——状态码虽是 409/503，body 却是成功封套，
 * 前端按顶层 error_code 解析拿到 undefined（实际嵌在 data 里），违反 wire 错误契约（m1-api-contract §1.4 / §2.2）。
 * responseBody 由 service 的幂等表回放给出：成功是资源快照，失败是首次冻结的业务错误 payload。
 */
export function replayResponse(c: Context<AppEnv>, responseBody: unknown, status: number): Response {
  if (status < 400) {
    return okWithStatus(c, responseBody, status);
  }
  const rc = c.get("requestContext");
  // 历史 failed_final 可能留有「ConflictErrorCode 但没有 current」的旧快照；继续按 409 回放会违反错误 ABI。
  // 非对象，或冲突 current 不是对象时统一 fail closed 为 500。新写链的 current 已在边界 mapper 通过 Zod。
  const isObject = typeof responseBody === "object" && responseBody !== null;
  const errorCode = isObject && "error_code" in responseBody ? responseBody.error_code : undefined;
  const isConflictCode = CONFLICT_ERROR_CODES.some((code) => code === errorCode);
  // publish 与 revert 的内容安全冻结体共享 ContentSafetyBlockedFailureBodySchema 校验网（#99）。
  const isContentSafetyCode = CONTENT_SAFETY_ERROR_CODES.some((code) => code === errorCode);
  const contentSafetyBody = isContentSafetyCode
    ? ContentSafetyBlockedFailureBodySchema.safeParse(responseBody)
    : null;
  const hasConflictCurrent =
    isObject &&
    "current" in responseBody &&
    typeof responseBody.current === "object" &&
    responseBody.current !== null;
  const malformed =
    !isObject ||
    (isConflictCode && !hasConflictCurrent) ||
    (contentSafetyBody !== null && !contentSafetyBody.success);
  const errorBody = malformed
    ? { error_code: "system.unknown", params: {} }
    : contentSafetyBody?.success === true
      ? contentSafetyBody.data
      : responseBody;
  const responseStatus = malformed ? 500 : status;
  const envelope = { ...errorBody, request_id: rc.requestId, trace_id: rc.traceId };
  const serialized = stringifyJsonWithFallback(envelope);
  return new Response(serialized, {
    status: responseStatus,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}
