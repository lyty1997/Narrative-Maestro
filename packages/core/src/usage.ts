import type {
  ChapterId,
  CurrencyCode,
  LlmCallStatus,
  LlmTaskKind,
  ProjectId,
  QuotaBucketId,
  QuotaScope,
  TenantContext,
  TenantId,
  TraceId,
  UsageEventId,
  UserId
} from "./types.ts";

export interface TokenUsage {
  // 四类 token 分开记，是为了以后能按 provider 的真实计价规则重算。
  // 不把它们提前揉成一个 total，避免后续价格策略变化时丢信息。
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheCreationTokens: number;
}

export interface LlmUsageEventRecord {
  // LLM 用量流水是 append-only journal。
  // 成功、失败、partial 失败都进同一张表，后续账单、限额、排障都从这里重放。
  readonly id: UsageEventId;
  readonly tenantId: TenantId;
  readonly userId: UserId;
  readonly projectId: ProjectId | null;
  readonly chapterId: ChapterId | null;
  readonly taskKind: LlmTaskKind;
  readonly provider: string;
  readonly modelRequested: string;
  readonly modelUsed: string;
  readonly status: LlmCallStatus;
  readonly usage: TokenUsage;
  readonly costMicrounits: bigint;
  readonly currency: CurrencyCode;
  readonly traceId: TraceId;
  readonly errorCode: string | null;
  readonly periodMonth: string;
  readonly occurredAt: Date;
}

export interface LlmUsageEventInput {
  readonly projectId: ProjectId | null;
  readonly chapterId: ChapterId | null;
  readonly taskKind: LlmTaskKind;
  readonly provider: string;
  readonly modelRequested: string;
  readonly modelUsed: string;
  readonly status: LlmCallStatus;
  readonly usage: TokenUsage;
  readonly costMicrounits: bigint;
  readonly currency: CurrencyCode;
  readonly traceId: TraceId;
  readonly errorCode: string | null;
  readonly occurredAt: Date;
}

export interface QuotaMonthlyBucketRecord {
  // 月度 bucket 是从流水聚合出来的缓存，类似 /proc 里给人看的统计快照。
  // 它可以被重算，所以不要把它当成唯一财务真相。
  readonly id: QuotaBucketId;
  readonly tenantId: TenantId;
  readonly userId: UserId;
  readonly projectId: ProjectId | null;
  readonly scope: QuotaScope;
  readonly periodMonth: string;
  readonly inputTokensConsumed: number;
  readonly outputTokensConsumed: number;
  readonly cacheHitTokensConsumed: number;
  readonly cacheCreationTokensConsumed: number;
  readonly costConsumedMicrounits: bigint;
  readonly currency: CurrencyCode;
  readonly updatedAt: Date;
}

export interface UsageLedger {
  // UsageLedger 是计量边界接口。
  // 真实数据库实现和当前内存实现都必须遵守：appendUsageEvent 成功后才算 LLM 调用可被上层接受。
  appendUsageEvent(ctx: TenantContext, input: LlmUsageEventInput): LlmUsageEventRecord;
  listUsageEvents(ctx: TenantContext): ReadonlyArray<LlmUsageEventRecord>;
  getMonthlyBucket(
    ctx: TenantContext,
    scope: QuotaScope,
    periodMonth: string,
    projectId?: ProjectId
  ): QuotaMonthlyBucketRecord | null;
}

interface ModelPrice {
  readonly inputPerMillionMicrounits: bigint;
  readonly outputPerMillionMicrounits: bigint;
  readonly cacheHitPerMillionMicrounits: bigint;
  readonly cacheCreationPerMillionMicrounits: bigint;
}

const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "mock-metered": {
    inputPerMillionMicrounits: 1_000_000n,
    outputPerMillionMicrounits: 1_000_000n,
    cacheHitPerMillionMicrounits: 100_000n,
    cacheCreationPerMillionMicrounits: 1_000_000n
  },
  "deepseek-chat": {
    inputPerMillionMicrounits: 500_000n,
    outputPerMillionMicrounits: 1_500_000n,
    cacheHitPerMillionMicrounits: 100_000n,
    cacheCreationPerMillionMicrounits: 500_000n
  },
  "deepseek-reasoner": {
    inputPerMillionMicrounits: 1_000_000n,
    outputPerMillionMicrounits: 4_000_000n,
    cacheHitPerMillionMicrounits: 200_000n,
    cacheCreationPerMillionMicrounits: 1_000_000n
  }
};

function charge(tokens: number, pricePerMillion: bigint, costMultiplier: number): bigint {
  if (!Number.isInteger(tokens) || tokens < 0) {
    throw new Error("token count must be a non-negative integer");
  }
  const base = (BigInt(tokens) * pricePerMillion) / 1_000_000n;
  return BigInt(Math.round(Number(base) * costMultiplier));
}

// 金额统一用 microunits(bigint)，不用 float。
// 类比内核里时间常用纳秒整数而不是浮点秒：避免长期累计时出现精度误差。
export function calculateCostMicrounits(input: {
  readonly modelUsed: string;
  readonly usage: TokenUsage;
  readonly costMultiplier?: number;
}): bigint {
  const price = MODEL_PRICES[input.modelUsed];
  if (price === undefined) {
    throw new Error(`missing price for model ${input.modelUsed}`);
  }
  const multiplier = input.costMultiplier ?? 1;
  return (
    charge(input.usage.inputTokens, price.inputPerMillionMicrounits, multiplier) +
    charge(input.usage.outputTokens, price.outputPerMillionMicrounits, multiplier) +
    charge(input.usage.cacheHitTokens, price.cacheHitPerMillionMicrounits, multiplier) +
    charge(input.usage.cacheCreationTokens, price.cacheCreationPerMillionMicrounits, multiplier)
  );
}

export function toPeriodMonth(date: Date, timezone: string): string {
  // 月度 reset 必须按用户 timezone 算，否则跨时区用户会在错误的日期切月。
  // 返回 YYYY-MM-01，作为 usage event 和 bucket 的共同分区键。
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit"
  }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  if (year === undefined || month === undefined) {
    throw new Error("failed to derive billing period month");
  }
  return `${year}-${month}-01`;
}

export function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheCreationTokens: 0
  };
}
