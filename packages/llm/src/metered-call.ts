/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：编排 LLM 物理调用、重试降级与逐 attempt 计量。
 */

/**
 * meteredLlmCall —— 全系统唯一 LLM 业务入口（llm-gateway-spec §8.1 / quota-billing §1）。
 *
 * 职责（「先用后记账」）：
 *   1) 归因校验（调 provider 之前 fail-fast）：chapterId 非空 ⟹ projectId 非空；并经注入的
 *      resolveChapterProjectId 强校验 chapter ∈ project（解析章节实属 project，跨项目/不可见即拒绝，不浪费 LLM 调用）。
 *   2) 外呼前校验 attempt / provider 身份 / 实际模型定价 / provider 加价系数，再调具体 adapter
 *      （网络调用在任何 PG 事务之外——不能持着事务等 LLM 返回）。
 *   3) 按已预检的 attempt 模型价格与 usage 算成本（失败/部分失败的已耗 token 也计入）。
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
  ResolveChapterProjectId,
  TokenUsage
} from "./contract.ts";
import { computeCostMicrounits, resolveModelPricing, type ModelPricingTable } from "./cost.ts";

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

// Gateway 传入的 attempt 与具体 adapter 不一致或 attempt_no 非法：外呼尚未发生，属于调用契约错误。
export class ProviderAttemptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderAttemptError";
  }
}

// ProviderPool 加价系数配置非法：外呼前硬失败，禁止 NaN / Infinity / 负成本进入账本。
export class InvalidProviderCostMultiplierError extends Error {
  readonly providerId: ProviderId;
  readonly multiplier: number;

  constructor(providerId: ProviderId, multiplier: number) {
    super(`provider 加价系数非法：${providerId} 必须是有限非负数，实际为 ${String(multiplier)}`);
    this.name = "InvalidProviderCostMultiplierError";
    this.providerId = providerId;
    this.multiplier = multiplier;
  }
}

export interface MeteredLlmCallDeps {
  provider: LlmProvider;
  // 记账短事务：开 PG 事务 → SET LOCAL RLS → 给 UsageRepository（appendUsageEvent / upsertMonthlyBucket）。
  withTenantTransaction: WithTenantTransaction;
  // 模型单价表（配置数据，A.12 供正式价；actual attempt 外呼前解析并校验，缺登记即 fail-fast）。
  pricing: ModelPricingTable;
  // provider 加价系数（ProviderPool.cost_multiplier）；组合根必须显式注入，mock 也显式返回 1，禁止缺配置静默错计。
  providerCostMultiplier: (provider: ProviderId) => number;
  // 章节归因强校验钩子：带 chapterId 的调用必传，解析章节实属 project 与归因比对（DB 查询委托调用方，保持本层 DB 无关）。
  resolveChapterProjectId?: ResolveChapterProjectId;
  // 用户时区解析钩子（注入式，同 resolveChapterProjectId）：返回 user.timezone（IANA 名），账期 period_month 按它对齐到「用户当月」。
  // 缺省（未注入）回退 'Asia/Shanghai'（与 users.timezone DB 默认一致）；DB 查询委托调用方，本层保持 DB 无关。
  resolveUserTimezone?: (ctx: Readonly<TenantContext>) => Promise<string>;
  // 注入时钟：算账期 period_month 用（不直接 new Date()，便于测试跨月）。
  clock: { now: () => Date };
  currency: CurrencyCode; // M1 'CNY'
}

// 账期 period_month 缺省时区：与 users.timezone DB 默认一致；钩子未注入或时区脏数据时回退到它。
const PERIOD_FALLBACK_TIMEZONE = "Asia/Shanghai";

// period_month：账期归属月的 1 日（YYYY-MM-01），按**用户时区**对齐（quota-billing §3）。
// 用 Intl 把 now（UTC 瞬间）投影到用户时区的日历年月——例如 UTC+8 用户在 UTC 6-30 16:30 调用，
// 本地已是 7-01，应归 7 月而非 UTC 的 6 月。非法 IANA 时区（DB 脏数据）回退默认时区，绝不让账期计算抛错阻断计费。
function resolvePeriodMonth(now: Date, timeZone: string): string {
  const format = (tz: string): Intl.DateTimeFormatPart[] =>
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" }).formatToParts(now);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = format(timeZone);
  } catch {
    parts = format(PERIOD_FALLBACK_TIMEZONE);
  }
  const yyyy = parts.find((p) => p.type === "year")?.value ?? "0000";
  const mm = parts.find((p) => p.type === "month")?.value ?? "01";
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

// 章节归因校验（调 provider 之前 fail-fast）：
//   ① chapterId 非空 ⟹ projectId 非空（章节成本必须能归项目）；
//   ② 强校验 chapter ∈ project——经注入的 resolveChapterProjectId 解析章节实际所属 project 与归因比对，
//      跨项目 / 章节不存在或不可见一律拒绝（带 chapterId 却没注入解析钩子也视为配置错误）。
async function assertChapterAttribution(
  deps: Readonly<MeteredLlmCallDeps>,
  tenantCtx: Readonly<TenantContext>,
  meterCtx: Readonly<MeteringContext>
): Promise<void> {
  if (meterCtx.chapterId === null) {
    return; // 无章节归因，跳过。
  }
  if (meterCtx.projectId === null) {
    throw new AttributionError("计量归因非法：chapterId 非空但 projectId 为空（章节成本必须能归属到项目）");
  }
  if (deps.resolveChapterProjectId === undefined) {
    throw new AttributionError(
      "计量归因非法：带 chapterId 的调用必须注入 resolveChapterProjectId 以校验 chapter ∈ project"
    );
  }
  const ownerProjectId = await deps.resolveChapterProjectId(tenantCtx, meterCtx.chapterId);
  if (ownerProjectId === null) {
    throw new AttributionError(
      `计量归因非法：章节不存在或不可见，无法归因（chapterId=${meterCtx.chapterId}）`
    );
  }
  if (ownerProjectId !== meterCtx.projectId) {
    throw new AttributionError(
      `计量归因跨项目：章节 ${meterCtx.chapterId} 实属项目 ${ownerProjectId}，不可计入项目 ${meterCtx.projectId}`
    );
  }
}

function assertProviderAttempt(
  provider: Readonly<LlmProvider>,
  attempt: Readonly<MeteredLlmCallInput["attempt"]>
): void {
  if (!Number.isSafeInteger(attempt.attemptNo) || attempt.attemptNo < 1) {
    throw new ProviderAttemptError(
      `provider attempt 非法：attemptNo 必须是 >= 1 的安全整数，实际为 ${String(attempt.attemptNo)}`
    );
  }
  if (provider.providerId !== attempt.providerId) {
    throw new ProviderAttemptError(
      `provider attempt 身份不匹配：计划为 ${attempt.providerId}，实际 adapter 为 ${provider.providerId}`
    );
  }
}

export async function meteredLlmCall(
  deps: Readonly<MeteredLlmCallDeps>,
  meterCtx: Readonly<MeteringContext>,
  input: Readonly<MeteredLlmCallInput>
): Promise<MeteredLlmCallResult> {
  // 1) 归因校验（调 provider 之前 fail-fast：跨项目 / 缺失归因不浪费 LLM 调用）。
  const tenantCtx: TenantContext = { tenantId: meterCtx.tenantId, userId: meterCtx.userId };
  await assertChapterAttribution(deps, tenantCtx, meterCtx);

  // Gateway 已钉死本次具体 attempt；所有会导致无法可信记账的配置错误都必须在外呼前暴露。
  assertProviderAttempt(deps.provider, input.attempt);
  const modelPricing = resolveModelPricing(input.attempt.model, deps.pricing);
  const providerCostMultiplier = deps.providerCostMultiplier(input.attempt.providerId);
  if (!Number.isFinite(providerCostMultiplier) || providerCostMultiplier < 0) {
    throw new InvalidProviderCostMultiplierError(input.attempt.providerId, providerCostMultiplier);
  }

  // 时区解析可能访问 DB；必须在 provider 前完成。解析失败时 fail-fast，不能先消耗 token 再留下无流水调用。
  const timeZone = deps.resolveUserTimezone
    ? await deps.resolveUserTimezone(tenantCtx)
    : PERIOD_FALLBACK_TIMEZONE;
  const periodMonth = resolvePeriodMonth(deps.clock.now(), timeZone);

  const isByok = input.isByok ?? false;

  // 2) 调 provider（事务之外）。
  const result = await deps.provider.call({
    taskId: input.taskId,
    taskKind: input.taskKind,
    model: input.attempt.model,
    messages: input.messages,
    budgetTokens: input.budgetTokens
  });

  // 3) 算成本：只使用外呼前已经解析/验证并快照的实际 attempt 模型价格与 multiplier。
  const costMicrounits = computeCostMicrounits(result.usage, modelPricing, providerCostMultiplier);
  // 4) 短 tenant 事务：usage event + user/project bucket 原子写入。
  const usageEvent: LlmUsageEventInput = {
    tenantId: meterCtx.tenantId,
    userId: meterCtx.userId,
    projectId: meterCtx.projectId,
    chapterId: meterCtx.chapterId,
    callId: result.callId,
    taskId: input.taskId,
    taskKind: input.taskKind,
    provider: input.attempt.providerId,
    modelRequested: input.modelRequested,
    modelUsed: input.attempt.model,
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
    modelRequested: input.modelRequested,
    modelUsed: input.attempt.model,
    providerUsed: input.attempt.providerId,
    content: result.content,
    usage: result.usage,
    status: result.status,
    costMicrounits,
    currency: deps.currency,
    contextCapacity: result.contextCapacity,
    periodMonth
  };
}
