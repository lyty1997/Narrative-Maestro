/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供API 幂等请求能力及其 API 层边界。
 */

/**
 * 写请求的 Idempotency-Key → CommandContext 解析（m1-api-contract §1.3b）。
 *
 * 角色：幂等键是「一次写操作的重放保护号」——客户端格式 `<scope>:<uuidv7>`，服务端以路由静态推导的
 * operation_type 为权威操作身份，断言 `key.scope === operation_type`。M1 写请求必带 key（状态机 missing → rejected）。
 *
 * 本函数只做边界校验（存在性 / 长度 / scope 一致），不算 request_hash——hash 由 service 用 domain command 算
 * （§1.3b：hash 含 command 全字段，不含 HTTP 概念），职责分明。
 */
import type { Context, MiddlewareHandler } from "hono";

import type { CommandContext } from "@narrative-maestro/core";
import {
  permitsCliGrantKey,
  CliOperationIdSchema,
  HttpOperationTypeSchema,
  UuidSchema
} from "@narrative-maestro/shared";
import type { OperationType } from "@narrative-maestro/shared";

import { AppError } from "./app-error.ts";
import type { AppEnv } from "../types.ts";

// 幂等键总长上限（§1.5.2）：scope 2-64 + 冒号 + uuid，整体不超过 128。
const MAX_KEY_LENGTH = 128;

function assertCliGrantKeyRoute(c: Context<AppEnv>): void {
  const key = c.req.header("Idempotency-Key");
  if (key === undefined) return; // 写路由自行区分缺失与非法。
  const url = new URL(c.req.url);
  if (!permitsCliGrantKey(c.req.method, url.pathname + url.search, key))
    throw new AppError("request.invalid_idempotency_key");
}

export const guardCliGrantKeys: MiddlewareHandler<AppEnv> = async (c, next) => {
  assertCliGrantKeyRoute(c);
  await next();
};

/**
 * 从请求头取 Idempotency-Key 并校验，产出 service 所需的 CommandContext。
 * 缺失 → request.idempotency_required；空值、超长、scope 不一致或 ID 非 UUID → request.invalid_idempotency_key。
 */
export function requireCommandContext(c: Context<AppEnv>, operationType: OperationType): CommandContext {
  const key = c.req.header("Idempotency-Key");
  if (key === undefined) {
    throw new AppError("request.idempotency_required", {
      logMessage: `写请求缺少 Idempotency-Key（operation_type=${operationType}）`
    });
  }
  if (key.length > MAX_KEY_LENGTH) {
    throw new AppError("request.invalid_idempotency_key", {
      logMessage: `Idempotency-Key 超长（${String(key.length)} > ${String(MAX_KEY_LENGTH)}）`
    });
  }
  assertCliGrantKeyRoute(c);
  // 以第一个冒号分隔 scope 与 id；scope 必须等于权威 operation_type，且冒号后须有非空 id。
  const colonIndex = key.indexOf(":");
  const scope = colonIndex >= 0 ? key.slice(0, colonIndex) : "";
  const id = colonIndex >= 0 ? key.slice(colonIndex + 1) : "";
  if (
    scope !== operationType ||
    !HttpOperationTypeSchema.safeParse(scope).success ||
    !UuidSchema.safeParse(id).success
  ) {
    throw new AppError("request.invalid_idempotency_key", {
      logMessage: `Idempotency-Key 形态非法：期望 ${operationType}:<id>`
    });
  }
  if (operationType === "cli.grant.activity") {
    const activityId = CliOperationIdSchema.safeParse(id);
    if (!activityId.success) {
      throw new AppError("request.invalid_idempotency_key");
    }
    return { operationType, idempotencyKey: operationType + ":" + activityId.data };
  }
  return { operationType, idempotencyKey: key };
}
