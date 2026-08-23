/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供 LLM Gateway 测试共用的确定性标识、provider 结果与内存计量事务替身。
 */

import type {
  LlmUsageEventRecord,
  QuotaMonthlyBucketRecord,
  TenantDb,
  UsageRepository,
  WithTenantTransaction
} from "@narrative-maestro/core";
import type {
  LlmProvider,
  LlmProviderResult,
  LlmProviderRequest,
  MeteredLlmCallDeps,
  ModelPricingTable
} from "@narrative-maestro/llm";

export const IDS = {
  tenant: "00000000-0000-7000-8000-000000000001",
  user: "00000000-0000-7000-8000-000000000002",
  project: "00000000-0000-7000-8000-000000000003",
  chapter: "00000000-0000-7000-8000-000000000004",
  task: "00000000-0000-7000-8000-000000000005",
  trace: "00000000-0000-7000-8000-000000000006",
  request: "00000000-0000-7000-8000-000000000007",
  call1: "00000000-0000-7000-8000-000000000011",
  call2: "00000000-0000-7000-8000-000000000012"
} as const;

export const TEST_PRICING: ModelPricingTable = {
  "mock-chat": { inputPerToken: 2, outputPerToken: 6 },
  "deepseek-v4-flash": { inputPerToken: 2, outputPerToken: 6 }
};

export interface UsageTestStore {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly events: readonly LlmUsageEventRecord[];
  readonly buckets: ReadonlyMap<string, QuotaMonthlyBucketRecord>;
}

export function makeUsageTestStore(options?: { readonly failAppend?: boolean }): UsageTestStore {
  const events: LlmUsageEventRecord[] = [];
  const buckets = new Map<string, QuotaMonthlyBucketRecord>();
  let idSequence = 100;
  const nextId = (): string => {
    idSequence += 1;
    return `00000000-0000-7000-8000-${idSequence.toString(16).padStart(12, "0")}`;
  };
  const bucketKey = (scope: string, userId: string, projectId: string | null, periodMonth: string): string =>
    `${scope}:${userId}:${projectId ?? "-"}:${periodMonth}`;

  const usage: UsageRepository = {
    listTaskUsage: (taskId, chapterId) =>
      Promise.resolve(events.filter((event) => event.taskId === taskId && event.chapterId === chapterId)),
    listProjectTaskUsage: (taskId, projectId) =>
      Promise.resolve(
        events.filter(
          (event) => event.taskId === taskId && event.projectId === projectId && event.chapterId === null
        )
      ),
    appendUsageEvent: (input) => {
      if (options?.failAppend === true) return Promise.reject(new Error("ledger unavailable"));
      const record: LlmUsageEventRecord = {
        id: nextId(),
        tenantId: input.tenantId,
        userId: input.userId,
        projectId: input.projectId ?? null,
        chapterId: input.chapterId ?? null,
        callId: input.callId,
        taskId: input.taskId,
        taskKind: input.taskKind,
        provider: input.provider,
        modelRequested: input.modelRequested,
        modelUsed: input.modelUsed,
        status: input.status,
        isByok: input.isByok,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cacheHitTokens: input.cacheHitTokens,
        cacheCreationTokens: input.cacheCreationTokens,
        costMicrounits: input.costMicrounits,
        currency: input.currency,
        traceId: input.traceId,
        errorCode: input.errorCode ?? null,
        periodMonth: input.periodMonth,
        occurredAt: new Date("2026-07-18T12:00:00.000Z")
      };
      events.push(record);
      return Promise.resolve(record);
    },
    upsertMonthlyBucket: (delta) => {
      const key = bucketKey(delta.scope, delta.userId, delta.projectId, delta.periodMonth);
      const current = buckets.get(key);
      const record: QuotaMonthlyBucketRecord = {
        id: current?.id ?? nextId(),
        tenantId: delta.tenantId,
        userId: delta.userId,
        projectId: delta.projectId,
        scope: delta.scope,
        periodMonth: delta.periodMonth,
        inputTokensConsumed: (current?.inputTokensConsumed ?? 0) + delta.inputTokens,
        outputTokensConsumed: (current?.outputTokensConsumed ?? 0) + delta.outputTokens,
        cacheHitTokensConsumed: (current?.cacheHitTokensConsumed ?? 0) + delta.cacheHitTokens,
        cacheCreationTokensConsumed: (current?.cacheCreationTokensConsumed ?? 0) + delta.cacheCreationTokens,
        costConsumedMicrounits: (current?.costConsumedMicrounits ?? 0) + delta.costMicrounits,
        currency: delta.currency,
        tokenLimitInput: null,
        tokenLimitOutput: null,
        costLimitMicrounits: null,
        warnThresholdReached: false,
        hardLimitReached: false,
        recomputedAt: null,
        updatedAt: new Date("2026-07-18T12:00:00.000Z")
      };
      buckets.set(key, record);
      return Promise.resolve(record);
    }
  };

  const withTenantTransaction: WithTenantTransaction = (_ctx, fn) => fn({ usage } as unknown as TenantDb);
  return { withTenantTransaction, events, buckets };
}

export function providerResult(
  request: Readonly<LlmProviderRequest>,
  overrides: Partial<LlmProviderResult> = {}
): LlmProviderResult {
  return {
    callId: request.callId,
    providerRequestId: "provider-request-1",
    model: request.model,
    content: "生成正文",
    usage: { inputTokens: 100, outputTokens: 20, cacheHitTokens: 10, cacheCreationTokens: 0 },
    status: "succeeded",
    contextCapacity: { used: 130, limit: 1_000_000, utilization: 0.00013 },
    finishReason: "stop",
    errorCode: null,
    ...overrides
  };
}

export function meteringDeps(
  provider: LlmProvider,
  store: Readonly<UsageTestStore>,
  overrides: Partial<Omit<MeteredLlmCallDeps, "provider" | "withTenantTransaction">> = {}
): MeteredLlmCallDeps {
  return {
    provider,
    withTenantTransaction: store.withTenantTransaction,
    pricing: TEST_PRICING,
    providerCostMultiplier: () => 1,
    clock: { now: () => new Date("2026-07-18T12:00:00.000Z") },
    currency: "CNY",
    ...overrides
  };
}
