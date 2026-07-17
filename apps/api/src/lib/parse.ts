/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供请求参数解析与 schema 校验能力及其 API 层边界。
 */

/**
 * 入站 JSON body 的 zod 解析（系统边界校验，§5）。解析失败统一映射成 request.validation_failed（400），
 * 内部细节（zod 报文）只落 logMessage、不进响应体。各路由 handler 复用，避免散写 try/catch。
 */
import type { Context } from "hono";
import type { z } from "zod";

import { AppError } from "./app-error.ts";
import type { AppEnv } from "../types.ts";

export async function parseJsonBody<T>(c: Context<AppEnv>, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new AppError("request.validation_failed", { logMessage: "请求体不是合法 JSON" });
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    // zod 报文进 logMessage（仅日志）；响应只暴露稳定错误码。
    throw new AppError("request.validation_failed", { logMessage: result.error.message });
  }
  return result.data;
}
