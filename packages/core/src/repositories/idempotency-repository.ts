/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义幂等记录仓储接口与数据访问契约。
 */

/**
 * IdempotencyRepository 边界（§6.6）。F9 后唯一约束 = (tenant_id, user_id, operation_type, idempotency_key)。
 * 状态机 processing → succeeded | failed_retryable | failed_final；replay 复现原 HTTP 响应。
 * begin/replay/conflict/in_progress 判定 + markSucceeded/Failed 由 withIdempotentUnitOfWork 统一驱动（§7.2）。
 */
import type { OperationType } from "@narrative-maestro/shared";

import type { TenantId, UserId } from "../context.ts";
import type { IdempotencyRecord } from "../domain/records.ts";

export interface IdempotencyBeginInput {
  tenantId: TenantId;
  userId: UserId;
  operationType: OperationType;
  idempotencyKey: string;
  requestHash: string;
  // 仅用于已上线规范化规则的向后兼容：调用方枚举语义等价的旧 hash；新记录始终写 requestHash。
  compatibleRequestHashes?: readonly string[];
  // 有损旧解析器的候选值只可读取已证实的历史终态；绝不能参与 reclaim。
  legacyRuleSnapshotHash?: string;
  legacyRuleIntentHash?: string;
  // 仅新记录写入；同 key+hash 的 reclaim 必须保留并返回首次值，忽略本次候选。
  operationContext?: unknown;
  expiresAt: Date;
}

// begin 的判定结果（§6.6）：已存在且 hash 不同 → conflict；processing 未超时 → in_progress；
// succeeded / failed_final → replay 原响应；failed_retryable 且 hash 同 → 可重新进入 processing（started）。
export type IdempotencyBeginResult =
  | { kind: "started"; record: IdempotencyRecord }
  | { kind: "replay_success"; responseStatus: number; responseBody: unknown }
  | { kind: "replay_failure"; responseStatus: number; responseBody: unknown }
  | { kind: "in_progress" }
  | { kind: "conflict" };

export interface IdempotencySuccessInput {
  id: string;
  responseStatus: number;
  responseBody: unknown;
  resourceType?: string;
  resourceId?: string;
}

export interface IdempotencyFailureInput {
  id: string;
  responseStatus: number;
  responseBody: unknown;
  errorCode: string;
}

// 失败终态使用 processing 条件 CAS。未命中时，Repository 在同一事务重读：若另一事务已经决定终态，
// 把该终态快照交还 UoW；不得用迟到的失败把 succeeded / failed_final 覆盖掉（#94）。
export type IdempotencyFailureTransitionResult =
  | { kind: "marked" }
  | { kind: "already_succeeded"; responseStatus: number; responseBody: unknown }
  | { kind: "already_failed_final"; responseStatus: number; responseBody: unknown };

export interface IdempotencyRepository {
  /** 只读提示：已存在时可跳过候选构造；所有冲突、重放和并发判定仍由 begin 负责。 */
  hasOperation(
    input: Pick<IdempotencyBeginInput, "tenantId" | "userId" | "operationType" | "idempotencyKey">
  ): Promise<boolean>;
  readLegacyVersionResponse(
    input: Pick<
      IdempotencyBeginInput,
      "tenantId" | "userId" | "operationType" | "idempotencyKey" | "requestHash"
    >
  ): Promise<{ responseStatus: number; responseBody: unknown } | null>;
  begin(input: IdempotencyBeginInput): Promise<IdempotencyBeginResult>;
  markSucceeded(input: IdempotencySuccessInput): Promise<void>;
  markFailedRetryable(input: IdempotencyFailureInput): Promise<IdempotencyFailureTransitionResult>;
  markFailedFinal(input: IdempotencyFailureInput): Promise<IdempotencyFailureTransitionResult>;
}
