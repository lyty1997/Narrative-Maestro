/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义LLM 用量仓储接口与数据访问契约。
 */

/**
 * UsageRepository 边界（§6.4）。llm_usage_events 是 append-only：禁止 UPDATE / DELETE；
 * append 失败必须让上层 LLM 调用失败（计量真相源不能丢）。
 */
import type { CurrencyCode, TaskKind } from "@narrative-maestro/shared";

import type { ChapterId, ProjectId, TenantId, UserId } from "../context.ts";
import type {
  LlmCallStatus,
  LlmUsageEventRecord,
  QuotaMonthlyBucketRecord,
  QuotaScope
} from "../domain/records.ts";

export interface LlmUsageEventInput {
  tenantId: TenantId;
  userId: UserId;
  projectId?: ProjectId | null;
  chapterId?: ChapterId | null;
  callId: string;
  taskId: string;
  taskKind: TaskKind;
  provider: string;
  modelRequested: string;
  modelUsed: string;
  status: LlmCallStatus;
  isByok: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheCreationTokens: number;
  costMicrounits: number;
  currency: CurrencyCode;
  traceId: string;
  errorCode?: string | null;
  periodMonth: string;
}

export interface UsageDelta {
  tenantId: TenantId;
  userId: UserId;
  projectId: ProjectId | null;
  scope: QuotaScope;
  periodMonth: string;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheCreationTokens: number;
  costMicrounits: number;
  currency: CurrencyCode;
}

/** 外呼前创建。数值以十进制字符串保存，原始用量仅从不可变流水回读。 */
export interface GatewayReservation {
  callId: string;
  tenantId: string;
  userId: string;
  projectId: string | null;
  chapterId: string | null;
  requestId: string;
  attemptNo: number;
  taskId: string;
  taskKind: string;
  traceId: string;
  provider: string;
  modelRequested: string;
  modelPlanned: string;
  requestedAt: Date;
  periodMonth: string;
  tariffVersion: string;
  band: string;
  currency: string;
  inputRate: string;
  hitRate: string;
  outputRate: string;
  multiplier: string;
}
export interface GatewayReceipt extends GatewayReservation {
  rejection: string | null;
  usageId: string | null;
  usage: LlmUsageEventRecord | null;
}
export interface GatewayAttemptStore {
  reserve(input: GatewayReservation): Promise<void>;
  finish(callId: string, outcome: { usageId: string } | { rejection: "429_not_accepted" }): Promise<void>;
  read(callId: string): Promise<GatewayReceipt | null>;
  listByRequest(requestId: string): Promise<readonly GatewayReceipt[]>;
}
export interface UsageRepository {
  readonly gatewayAttempts?: GatewayAttemptStore;
  appendUsageEvent(input: LlmUsageEventInput): Promise<LlmUsageEventRecord>;
  upsertMonthlyBucket(delta: UsageDelta): Promise<QuotaMonthlyBucketRecord>;
  /** Writer 崩溃恢复按稳定 task identity 读取已提交的 append-only terminal usage 证据。 */
  listTaskUsage(taskId: string, chapterId: ChapterId): Promise<readonly LlmUsageEventRecord[]>;
  /** Director 崩溃恢复按 task/project 读取 chapter_id IS NULL 的 append-only usage 证据。 */
  listProjectTaskUsage(taskId: string, projectId: ProjectId): Promise<readonly LlmUsageEventRecord[]>;
}
