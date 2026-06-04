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
}
