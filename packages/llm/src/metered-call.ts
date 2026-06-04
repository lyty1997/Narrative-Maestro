/**
 * meteredLlmCall —— 全系统唯一 LLM 业务入口（llm-gateway-spec §8.1 / quota-billing §1）。
 *
 * 职责（「先用后记账」）：
 *   1) 归因校验：chapterId 非空时 projectId 必须非空（章节成本必须能归到项目）。
 *   2) 调 provider（网络调用，在任何 PG 事务之外——不能持着事务等 LLM 返回）。
 *   3) 按 usage 算成本（失败/部分失败的已耗 token 也计入）。
 *   4) 在一个短的 tenant 事务里把 usage event + user/project 月度 bucket 原子写入。
 *   5) 记账写失败 ⇒ 本次调用对上层视为失败（抛 MeteringWriteError）——「用了但没记账」绝不允许。
 *
 * 边界：本函数不参与业务的幂等 UoW 事务（那是 chapter.generate 等外层操作的事），
 *       只为「记账」开自己的短事务，符合 contract §7.3 跨存储「外部副作用夹在短事务之间」的形态。
 *       provider.call 若抛传输层异常（无 usage/callId）则直接上抛，由上层（A.12）的重试/兜底处理。
 */
import type {
  LlmUsageEventInput,
  ProjectId,
  QuotaScope,
  TenantContext,
  UsageDelta,
  WithTenantTransaction
} from "@narrative-maestro/core";
import type { CurrencyCode } from "@narrative-maestro/shared";

import type {
  LlmProvider,
  MeteredLlmCallInput,
  MeteredLlmCallResult,
  MeteringContext,
  ProviderId,
  TokenUsage
} from "./contract.ts";
import { computeCostMicrounits, type ModelPricingTable } from "./cost.ts";

// 计量流水写入失败：本次调用视为失败（用了但没记账不允许），用独立类型让上层可识别。
export class MeteringWriteError extends Error {
  constructor(cause: unknown) {
    super("LLM 计量流水写入失败：本次调用视为失败（用了但没记账不允许）", { cause });
    this.name = "MeteringWriteError";
  }
}

// 计量归因非法（如章节成本无项目归属）：调用尚未发生 provider 请求，纯参数错误。
export class AttributionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttributionError";
  }
}

export interface MeteredLlmCallDeps {
  provider: LlmProvider;
  // 记账短事务：开 PG 事务 → SET LOCAL RLS → 给 UsageRepository（appendUsageEvent / upsertMonthlyBucket）。
  withTenantTransaction: WithTenantTransaction;
  // 模型单价表（配置数据，A.12 供正式价；缺登记 → computeCostMicrounits 抛 UnknownModelPricingError）。
  pricing: ModelPricingTable;
  // provider 加价系数（ProviderPool.cost_multiplier）；M1 mock 默认 1。
  providerCostMultiplier?: (provider: ProviderId) => number;
  // 注入时钟：算账期 period_month 用（不直接 new Date()，便于测试跨月）。
  clock: { now: () => Date };
  currency: CurrencyCode; // M1 'CNY'
}

// period_month：账期归属月的 1 日（YYYY-MM-01）。
// M1 按 UTC 月对齐；按 user.timezone 对齐留后续（user.timezone 进 schema 后替换此处）。
function resolvePeriodMonth(now: Date): string {
  const yyyy = now.getUTCFullYear().toString().padStart(4, "0");
  const mm = (now.getUTCMonth() + 1).toString().padStart(2, "0");
  return `${yyyy}-${mm}-01`;
}

// 由计量结果拼一个 bucket 增量（user / project 两种 scope 复用）。
function buildDelta(
  meterCtx: Readonly<MeteringContext>,
  scope: QuotaScope,
  projectId: ProjectId | null,
  costMicrounits: number,
  usage: Readonly<TokenUsage>,
  periodMonth: string,
  currency: CurrencyCode
): UsageDelta {
  return {
    tenantId: meterCtx.tenantId,
    userId: meterCtx.userId,
    projectId,
    scope,
    periodMonth,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheHitTokens: usage.cacheHitTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    costMicrounits,
    currency
  };
}

export async function meteredLlmCall(
  deps: Readonly<MeteredLlmCallDeps>,
  meterCtx: Readonly<MeteringContext>,
  input: Readonly<MeteredLlmCallInput>
): Promise<MeteredLlmCallResult> {
  // 1) 归因校验：有 chapterId 必须有 projectId（章节成本必须能归属到项目）。
  if (meterCtx.chapterId !== null && meterCtx.projectId === null) {
    throw new AttributionError("计量归因非法：chapterId 非空但 projectId 为空（章节成本必须能归属到项目）");
  }

  const isByok = input.isByok ?? false;
  const multiplierFn = deps.providerCostMultiplier ?? ((): number => 1);

  // 2) 调 provider（事务之外）。
  const result = await deps.provider.call({
    taskId: input.taskId,
    taskKind: input.taskKind,
    model: input.model,
    messages: input.messages,
    budgetTokens: input.budgetTokens
  });

  // 3) 算成本（按实际执行模型 modelUsed 计价；失败/部分失败的已耗 token 也计入）。
  const costMicrounits = computeCostMicrounits(
    result.usage,
    result.modelUsed,
    deps.pricing,
    multiplierFn(result.providerUsed)
  );
  const periodMonth = resolvePeriodMonth(deps.clock.now());

  // 4) 短 tenant 事务：usage event + user/project bucket 原子写入。
  const tenantCtx: TenantContext = { tenantId: meterCtx.tenantId, userId: meterCtx.userId };
  const usageEvent: LlmUsageEventInput = {
    tenantId: meterCtx.tenantId,
    userId: meterCtx.userId,
    projectId: meterCtx.projectId,
    chapterId: meterCtx.chapterId,
    callId: result.callId,
    taskId: input.taskId,
    taskKind: input.taskKind,
    provider: result.providerUsed,
    modelRequested: input.model,
    modelUsed: result.modelUsed,
    status: result.status,
    isByok,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    cacheHitTokens: result.usage.cacheHitTokens,
    cacheCreationTokens: result.usage.cacheCreationTokens,
    costMicrounits,
    currency: deps.currency,
    traceId: input.traceId,
    errorCode: result.errorCode ?? null,
    periodMonth
  };

  try {
    await deps.withTenantTransaction(tenantCtx, async (tx) => {
      await tx.usage.appendUsageEvent(usageEvent);
      // user 级 bucket：跨项目累计，projectId = null。
      await tx.usage.upsertMonthlyBucket(
        buildDelta(meterCtx, "user", null, costMicrounits, result.usage, periodMonth, deps.currency)
      );
      // project 级 bucket：仅当本次调用有项目归属。
      if (meterCtx.projectId !== null) {
        await tx.usage.upsertMonthlyBucket(
          buildDelta(
            meterCtx,
            "project",
            meterCtx.projectId,
            costMicrounits,
            result.usage,
            periodMonth,
            deps.currency
          )
        );
      }
    });
  } catch (err) {
    // 记账失败 → 阻断业务（即便 provider 已返回也视为失败）。
    throw new MeteringWriteError(err);
  }

  return {
    callId: result.callId,
    modelRequested: input.model,
    modelUsed: result.modelUsed,
    providerUsed: result.providerUsed,
    content: result.content,
    usage: result.usage,
    status: result.status,
    costMicrounits,
    currency: deps.currency,
    contextCapacity: result.contextCapacity,
    periodMonth
  };
}
