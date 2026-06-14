/**
 * 业务路由的共用边界小工具：path UUID 校验、列表分页 query 解析、domain Page → wire PageMeta。
 * 把这些散在各 handler 的样板收敛到一处，handler 只表达业务。
 */
import type { Context } from "hono";

import { UuidSchema } from "@narrative-maestro/shared";
import type { PageQuery } from "@narrative-maestro/core";

import { AppError } from "./app-error.ts";
import type { PageMeta } from "./response.ts";
import type { AppEnv } from "../types.ts";

// 列表默认 / 最大每页条数（§1.4：后端必须 clamp 到最大值）。
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
// cursor 不透明字符串字符集（§1.5.2：base64url，1-2048 字符）。
const CURSOR_RE = /^[A-Za-z0-9_-]{1,2048}$/;

/**
 * 读 path 参数并校验是 UUID；非法 → 直接按「资源不存在」处理（404），避免把非法字符串塞进 uuid 列触发 PG 500。
 * notFoundCode 由调用方按资源种类传入（project.not_found / chapter.not_found）。
 */
export function requireUuidParam(
  c: Context<AppEnv>,
  paramName: string,
  notFoundCode: "project.not_found" | "chapter.not_found"
): string {
  // 动态参数名下 Hono 返回 string | undefined；undefined 与非 UUID 一并按「不存在」处理。
  const value = c.req.param(paramName);
  if (value === undefined || !UuidSchema.safeParse(value).success) {
    throw new AppError(notFoundCode, {
      params: { [paramName]: value ?? "" },
      logMessage: `path 参数 ${paramName} 非 UUID：${value ?? "<undefined>"}`
    });
  }
  return value;
}

// 解析后的分页查询：domain PageQuery + 原样回传给前端的 cursor（用于回填 wire PageMeta.cursor）。
export interface ParsedPageQuery {
  readonly query: PageQuery;
  readonly cursor: string | undefined;
}

/**
 * 解析 ?limit= / ?cursor=。limit 缺省 20、clamp 到 [1,100]；cursor 校验 base64url 字符集，非法 → request.invalid_cursor。
 */
export function parsePageQuery(c: Context<AppEnv>): ParsedPageQuery {
  const rawLimit = c.req.query("limit");
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== undefined) {
    const parsed = Number.parseInt(rawLimit, 10);
    // 非数字 → 退回默认；数字则 clamp 到 [1, MAX]。
    if (Number.isInteger(parsed)) {
      limit = Math.min(Math.max(parsed, 1), MAX_LIMIT);
    }
  }

  const cursor = c.req.query("cursor");
  if (cursor !== undefined && !CURSOR_RE.test(cursor)) {
    throw new AppError("request.invalid_cursor", { logMessage: "cursor 非 base64url / 超长" });
  }

  return {
    // exactOptionalPropertyTypes：cursor 可选属性按存在与否条件展开，不赋 undefined。
    query: { limit, ...(cursor !== undefined ? { cursor } : {}) },
    cursor
  };
}

// domain Page 的 nextCursor + 本次请求的 limit/cursor → wire PageMeta（§1.4）。
export function toPageMeta(nextCursor: string | null, limit: number, cursor: string | undefined): PageMeta {
  return {
    cursor: cursor ?? null,
    next_cursor: nextCursor,
    limit,
    has_more: nextCursor !== null
  };
}
