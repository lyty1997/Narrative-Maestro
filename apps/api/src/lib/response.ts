/**
 * 成功响应封套（m1-api-contract §1.4）。meta 注入 request_id / trace_id，供前端链路追踪。
 * 失败响应不走这里——由 error-handler 的全局 onError 统一产出 ErrorResponse。
 */
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import type { AppEnv } from "../types.ts";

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
  return c.json({ data, meta: buildMeta(c) }, status);
}

// 列表成功响应：{ data, page, meta }（cursor 分页，§1.4）。
export function okList(c: Context<AppEnv>, items: readonly unknown[], page: Readonly<PageMeta>): Response {
  return c.json({ data: items, page, meta: buildMeta(c) });
}

// 动态 status 的成功响应：幂等重放命中时，status 是运行期从幂等表读出的 number（非字面量），
// 走不了 c.json 的 ContentfulStatusCode 字面量约束，故用原生 Response（同 onError 的处理），meta 仍注入当次请求。
export function okWithStatus(c: Context<AppEnv>, data: unknown, status: number): Response {
  return new Response(JSON.stringify({ data, meta: buildMeta(c) }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

/**
 * 幂等重放响应分流：成功终态快照（2xx）→ data 成功封套；失败终态快照（非 2xx，幂等表存的形如 {error_code, params}）→
 * 错误封套（与 onError 同形 {error_code, params, request_id, trace_id} + 原 status）。
 *
 * 不分流的话，失败重放会被 okWithStatus 误包成 `{data:{error_code,...}}`——状态码虽是 409/503，body 却是成功封套，
 * 前端按顶层 error_code 解析拿到 undefined（实际嵌在 data 里），违反 wire 错误契约（m1-api-contract §1.4 / §2.2）。
 * responseBody 由 service 的幂等表回放给出：成功是资源快照、失败是 {error_code, params}（idempotent-uow markFailure 落库形状）。
 */
export function replayResponse(c: Context<AppEnv>, responseBody: unknown, status: number): Response {
  if (status < 400) {
    return okWithStatus(c, responseBody, status);
  }
  const rc = c.get("requestContext");
  // 失败终态快照恒为对象 {error_code, params}；防御性兜底非对象情形为 system.unknown。
  const errorBody =
    typeof responseBody === "object" && responseBody !== null
      ? responseBody
      : { error_code: "system.unknown", params: {} };
  return new Response(JSON.stringify({ ...errorBody, request_id: rc.requestId, trace_id: rc.traceId }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}
