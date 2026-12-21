/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验并生成 Web 持久幂等 key，不持有业务 operation 生命周期或重试状态。
 */

import { createUuidV7, HttpOperationTypeSchema } from "@narrative-maestro/shared";
import { z } from "zod";

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const BrowserGeneratedOperationTypeSchema = HttpOperationTypeSchema.exclude([
  "chapter.review",
  "cli.contribution.create",
  "cli.director.reply"
]);

export type BrowserGeneratedOperationType = z.infer<typeof BrowserGeneratedOperationTypeSchema>;

export const IdempotencyKeySchema = z
  .string()
  .max(128)
  .superRefine((key, context) => {
    const separatorIndex = key.indexOf(":");
    const scope = separatorIndex < 0 ? "" : key.slice(0, separatorIndex);
    const operationId = separatorIndex < 0 ? "" : key.slice(separatorIndex + 1);
    if (!BrowserGeneratedOperationTypeSchema.safeParse(scope).success || !UUID_V7_PATTERN.test(operationId)) {
      context.addIssue({
        code: "custom",
        message: "Idempotency-Key 必须形如 <OperationType>:<uuidv7>"
      });
    }
  })
  .brand<"IdempotencyKey">();

export type IdempotencyKey = z.infer<typeof IdempotencyKeySchema>;

/** 网页只生成本人可发起的操作，排除服务端自动审核、外部交稿和外部回答。 */
export function createIdempotencyKey(scope: BrowserGeneratedOperationType): IdempotencyKey {
  const operationType = BrowserGeneratedOperationTypeSchema.parse(scope);
  return IdempotencyKeySchema.parse(`${operationType}:${createUuidV7()}`);
}

export function parseIdempotencyKey(key: unknown): IdempotencyKey {
  return IdempotencyKeySchema.parse(key);
}
