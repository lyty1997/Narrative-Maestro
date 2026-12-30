/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供请求参数解析与 schema 校验能力及其 API 层边界。
 */

/**
 * 入站 JSON body 的 zod 解析（系统边界校验，§5）。解析失败统一映射成 request.validation_failed（400），
 * 日志只保留校验类型，避免未经信任的字段名带出正文或凭据。各路由 handler 复用。
 */
import type { Context } from "hono";
import type { z } from "zod";

import { AppError } from "./app-error.ts";
import { webAdmission } from "../middleware/auth-boundary.ts";
import type { AppEnv } from "../types.ts";

export async function parseJsonBody<T>(
  c: Context<AppEnv>,
  schema: z.ZodType<T>,
  options?: { strictUtf8: true }
): Promise<T> {
  let raw: unknown;
  try {
    // 逐字交稿时，拒绝损坏的编码，不能默默以替换字符改写原文。
    raw = options?.strictUtf8
      ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await c.req.arrayBuffer()))
      : await c.req.json();
  } catch {
    throw new AppError("request.validation_failed", { logMessage: "请求体不是合法 JSON" });
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    // 完整 zod 报文会回显用户提交的未知字段名。
    const kinds = new Set(result.error.issues.map((issue) => issue.code));
    throw new AppError("request.validation_failed", {
      logMessage: `请求校验失败（${[...kinds].join(",")}）`
    });
  }
  // body-limit 后仍要异步读取替换后的 Request。两段读取及校验全部完成再核实一次，
  // 不能把登录失效误译为 JSON 错误，也不取消或重试随后已经开始的业务事务。
  const admission = webAdmission(c);
  if (admission) {
    const check = await admission.verifyWrite();
    check();
  }
  return result.data;
}
