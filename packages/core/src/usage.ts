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
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheCreationTokens: number;
}

export interface LlmUsageEventRecord {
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
