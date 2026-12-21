/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现JSON 请求体分档限制中间件及其请求安全边界。
 */

/**
 * #77 JSON 请求体解析前硬上限。按原始字节计数，位于 auth/CSRF 之后、c.req.json() 之前。
 *
 * Hono bodyLimit 同时覆盖可信 Content-Length 快拒与未知长度/chunked 增量计数；onError 只抛 AppError，
 * 由全局错误处理器生成统一 JSON 封套，避免纯文本 413 或误落 system.unknown。
 */
import { DRAFT_REQUEST_BYTES } from "@narrative-maestro/shared";
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

import { AppError } from "../lib/app-error.ts";
import type { AppEnv } from "../types.ts";

export const JSON_BODY_LIMIT_BYTES = {
  compact: 32 * 1024,
  project: 64 * 1024,
  longConfig: 256 * 1024,
  draft: DRAFT_REQUEST_BYTES
} as const;

export type JsonBodyLimitTier = keyof typeof JSON_BODY_LIMIT_BYTES;

const PROJECT_ITEM_RE = /^\/api\/v1\/projects\/[^/]+$/;
const RULE_CREATE_RE = /^\/api\/v1\/projects\/[^/]+\/rules$/;
const OUTLINE_CREATE_RE = /^\/api\/v1\/projects\/[^/]+\/outlines$/;
const RULE_ITEM_RE = /^\/api\/v1\/rules\/[^/]+$/;
const OUTLINE_ITEM_RE = /^\/api\/v1\/outlines\/[^/]+$/;
const DRAFT_RE = /^\/api\/v1\/chapters\/[^/]+\/draft$/;

function normalizedPath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** 路由未显式分类时固定落 compact，未来新增 JSON 写路由 fail closed。 */
export function selectJsonBodyLimitTier(method: string, rawPath: string): JsonBodyLimitTier {
  const verb = method.toUpperCase();
  const path = normalizedPath(rawPath);
  if (verb === "POST" && (path === "/api/cli/v1/contributions" || path === "/api/cli/v1/session"))
    return "draft";
  if (verb === "PATCH" && DRAFT_RE.test(path)) return "draft";
  if (
    (verb === "POST" && (RULE_CREATE_RE.test(path) || OUTLINE_CREATE_RE.test(path))) ||
    (verb === "PATCH" && (RULE_ITEM_RE.test(path) || OUTLINE_ITEM_RE.test(path)))
  ) {
    return "longConfig";
  }
  if ((verb === "POST" && path === "/api/v1/projects") || (verb === "PATCH" && PROJECT_ITEM_RE.test(path))) {
    return "project";
  }
  return "compact";
}

function createLimiter(maxBytes: number): MiddlewareHandler<AppEnv> {
  return bodyLimit({
    maxSize: maxBytes,
    onError: () => {
      throw new AppError("request.body_too_large", {
        params: { max_bytes: maxBytes },
        logMessage: `JSON 请求体超过解析前字节上限 ${maxBytes}`
      });
    }
  });
}

const LIMITERS: Readonly<Record<JsonBodyLimitTier, MiddlewareHandler<AppEnv>>> = {
  compact: createLimiter(JSON_BODY_LIMIT_BYTES.compact),
  project: createLimiter(JSON_BODY_LIMIT_BYTES.project),
  longConfig: createLimiter(JSON_BODY_LIMIT_BYTES.longConfig),
  draft: createLimiter(JSON_BODY_LIMIT_BYTES.draft)
};

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export const dynamicJsonBodyLimit: MiddlewareHandler<AppEnv> = (c, next) => {
  if (SAFE_METHODS.has(c.req.method.toUpperCase())) return next();
  const tier = selectJsonBodyLimitTier(c.req.method, c.req.path);
  return LIMITERS[tier](c, next);
};
