/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供API 路由辅助函数能力及其 API 层边界。
 */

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

// 列表默认 / 最大每页条数（§1.4：后端必须 clamp 到各接口声明的最大值）。
// MAX_LIMIT 是缺省上限；每个端点的上限由契约逐条声明（§1.5.1），调用方按需用 maxLimit 覆盖
//（如 §7.5 版本列表上限 50）——避免单一全局常量对「上限更小」的端点放宽页大小。
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const POSITIVE_DECIMAL_INTEGER_RE = /^[0-9]+$/;
// cursor 不透明字符串字符集（§1.5.2：base64url，1-2048 字符）。
const CURSOR_RE = /^[A-Za-z0-9_-]{1,2048}$/;

/**
 * 读 path 参数并校验是 UUID；非法 → 直接按「资源不存在」处理（404），避免把非法字符串塞进 uuid 列触发 PG 500。
 * notFoundCode 由调用方按资源种类传入；errorParamName 可把内部 camelCase 路由名映射为 wire snake_case。
 */
export function requireUuidParam(
  c: Context<AppEnv>,
  paramName: string,
  notFoundCode:
    | "project.not_found"
    | "chapter.not_found"
    | "rule.not_found"
    | "outline.not_found"
    | "director.side_thread_not_found",
  errorParamName: "project_id" | "chapter_id" | "rule_id" | "outline_id" | "side_thread_id"
): string {
  // 动态参数名下 Hono 返回 string | undefined；undefined 与非 UUID 一并按「不存在」处理。
  const value = c.req.param(paramName);
  if (value === undefined || !UuidSchema.safeParse(value).success) {
    throw new AppError(notFoundCode, {
      params: { [errorParamName]: value ?? "" },
      logMessage: `path 参数 ${paramName} 非 UUID：${value ?? "<undefined>"}`
    });
  }
  return value;
}

// 只允许显式、单次选择扩展读取。未提供开关时返回原响应。
export function includeField(c: Context<AppEnv>, field: string): boolean {
  const args = c.req.queries(field) ?? [];
  if (args.length > 1 || args.some((value) => value !== "true" && value !== "false"))
    throw new AppError("request.validation_failed", {
      params: { field },
      logMessage: field + " 应为单个布尔值"
    });
  return args[0] === "true";
}

// 解析后的分页查询：domain PageQuery + 原样回传给前端的 cursor（用于回填 wire PageMeta.cursor）。
export interface ParsedPageQuery {
  readonly query: PageQuery;
  readonly cursor: string | undefined;
}

export interface PageQueryOptions {
  readonly maxLimit?: number;
  readonly defaultLimit?: number;
}

/**
 * 完整解析 URL query 中的正十进制安全整数。先锁词法再转 number，避免裸 Number() 接受 0x10、1e3、空白；
 * 字段自身上限仍交给调用方的共享 zod schema，分页 limit 则在解析后按端点契约 clamp。
 */
export function parsePositiveDecimalInteger(rawValue: string, field: string): number {
  // 只有词法完整命中后才做数值转换；invalid lexeme 不借 Number() 的宽松语义产生中间业务值。
  const parsed = POSITIVE_DECIMAL_INTEGER_RE.test(rawValue) ? Number(rawValue) : null;
  if (parsed === null || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new AppError("request.validation_failed", {
      params: { field },
      logMessage: `${field} 必须是完整正十进制安全整数：${rawValue}`
    });
  }
  return parsed;
}

/**
 * 解析 ?limit= / ?cursor=。limit 缺省 defaultLimit、clamp 到 [1, maxLimit]；cursor 校验 base64url 字符集，
 * 非法 → request.invalid_cursor。各端点按契约覆盖默认值或上限（如章节列表默认 50、项目/版本列表最大 50）。
 */
export function parsePageQuery(
  c: Context<AppEnv>,
  options: Readonly<PageQueryOptions> = {}
): ParsedPageQuery {
  const maxLimit = options.maxLimit ?? MAX_LIMIT;
  const defaultLimit = options.defaultLimit ?? DEFAULT_LIMIT;
  const rawLimit = c.req.query("limit");
  let limit = Math.min(Math.max(defaultLimit, 1), maxLimit);
  if (rawLimit !== undefined) {
    // Number.parseInt 会把 20junk/1e2/1.5 静默截成 20/1/1；API integer 必须完整消费输入。
    const parsed = parsePositiveDecimalInteger(rawLimit, "limit");
    limit = Math.min(parsed, maxLimit);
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
