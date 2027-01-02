/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 PostgreSQL 持久幂等操作的传输无关共享 ABI。
 */

import { z } from "zod";

/**
 * 当前应用允许写入 idempotency_keys.operation_type 的精确语义闭集。
 * PostgreSQL 只约束 text 的长度与 key scope 文法；新增持久幂等操作必须先在这里登记。
 */
export const OPERATION_TYPES = [
  "project.create",
  "chapter.create",
  "chapter.draft.discard",
  "chapter.publish",
  "chapter.revert",
  "chapter.generate",
  "chapter.review",
  "chapter.review.decision.create",
  "director.message.create",
  "project.stage.advance",
  "outline.create",
  "outline.delete",
  "rule.create",
  "cli.grant.create",
  "cli.grant.extend",
  "cli.grant.revoke",
  "cli.contribution.create",
  "cli.catalog.authorize",
  "cli.catalog.revoke",
  "cli.director.chat",
  "cli.director.reply",
  "material.confirm",
  "material.version.create",
  "chapter.draft.adopt",
  "cli.grant.activity",
  "cli.grant.renew",
  "cli.grant.end"
] as const;

export const OperationTypeSchema = z.enum(OPERATION_TYPES);
export type OperationType = z.infer<typeof OperationTypeSchema>;

// 这两种操作从已核验的委托及 operation_id 派生，不能接受普通请求头指定的键。
export const DELEGATED_GRANT_OPERATIONS = ["cli.grant.renew", "cli.grant.end"] as const;
export const HttpOperationTypeSchema = OperationTypeSchema.exclude(DELEGATED_GRANT_OPERATIONS);
