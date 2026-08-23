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

export interface UsageRepository {
  appendUsageEvent(input: LlmUsageEventInput): Promise<LlmUsageEventRecord>;
  upsertMonthlyBucket(delta: UsageDelta): Promise<QuotaMonthlyBucketRecord>;
  /** Writer 崩溃恢复按稳定 task identity 读取已提交的 append-only terminal usage 证据。 */
  listTaskUsage(taskId: string, chapterId: ChapterId): Promise<readonly LlmUsageEventRecord[]>;
  /** Director 崩溃恢复按 task/project 读取 chapter_id IS NULL 的 append-only usage 证据。 */
  listProjectTaskUsage(taskId: string, projectId: ProjectId): Promise<readonly LlmUsageEventRecord[]>;
}
