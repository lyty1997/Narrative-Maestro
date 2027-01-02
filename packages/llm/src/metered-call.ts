/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：编排 LLM 物理调用、重试降级与逐 attempt 计量。
 */

/**
 * meteredLlmCall / meteredLlmStream —— 全系统同步 / 流式 LLM 计量入口
 * （llm-gateway-spec §8.1 / quota-billing §1）。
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
 *       provider.call / callStream 若抛传输层异常（无 terminal usage）则直接上抛，由上层（A.12）的重试处理。
 */
import type {
  GatewayReservation,
  GatewayReceipt,
  LlmUsageEventInput,
  LlmUsageEventRecord,
  ProjectId,
  QuotaScope,
  TenantContext,
  UsageDelta,
  WritingAttemptGuard,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { UuidSchema, type CurrencyCode } from "@narrative-maestro/shared";

import { DeepSeekProvider } from "./deepseek-provider.ts";
import { FLASH_MODEL, isFlashModel } from "./deepseek-models.ts";
import { LlmProviderError, NotAcceptedError } from "./provider-error.ts";
import { MockLlmProvider } from "./mock-provider.ts";
import { LOCAL_PROVIDER_ID, LocalLlmProvider } from "./local-provider.ts";
import type {
  LlmProvider,
  LlmProviderCallOptions,
  LlmProviderRequest,
  LlmProviderResult,
  LlmProviderStreamObserver,
  MeteredLlmCallInput,
  MeteredLlmCallResult,
  MeteringContext,
  ProviderId,
  ResolveChapterProjectId,
  TokenUsage
} from "./contract.ts";
import {
  computeCostMicrounits,
  resolveModelPricing,
  resolveFlashPricing,
  type FlashTariff,
  type ModelPricing,
  type ModelPricingTable
} from "./cost.ts";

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

// Gateway attempt 或 provider 终态违反身份、usage、status / content 不变量时使用的调用契约错误。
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
  readonly writingAttempt?: WritingAttemptGuard | undefined;
  provider: LlmProvider;
  // 记账短事务：开 PG 事务 → SET LOCAL RLS → 给 UsageRepository（appendUsageEvent / upsertMonthlyBucket）。
  withTenantTransaction: WithTenantTransaction;
  // 模型单价表（配置数据，A.12 供正式价；actual attempt 外呼前解析并校验，缺登记即 fail-fast）。
  pricing: ModelPricingTable;
  readonly flashTariff?: FlashTariff;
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
  if (!UuidSchema.safeParse(attempt.callId).success) {
    throw new ProviderAttemptError(`provider attempt 非法：callId 必须是 UUID，实际为 ${attempt.callId}`);
  }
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
  if (attempt.model.trim().length === 0 || attempt.providerId.trim().length === 0) {
    throw new ProviderAttemptError("provider attempt 非法：model / providerId 不能为空");
  }
}

interface PreparedMeteredAttempt {
  readonly reservation?: GatewayReservation;
  readonly tenantCtx: TenantContext;
  readonly modelPricing: Readonly<ModelPricing>;
  readonly providerCostMultiplier: number;
  readonly periodMonth: string;
  readonly isByok: boolean;
}

async function prepareMeteredAttempt(
  deps: Readonly<MeteredLlmCallDeps>,
  meterCtx: Readonly<MeteringContext>,
  input: Readonly<MeteredLlmCallInput>
): Promise<PreparedMeteredAttempt> {
  // 1) 归因校验（调 provider 之前 fail-fast：跨项目 / 缺失归因不浪费 LLM 调用）。
  const tenantCtx: TenantContext = { tenantId: meterCtx.tenantId, userId: meterCtx.userId };
  await assertChapterAttribution(deps, tenantCtx, meterCtx);

  // Gateway 已钉死本次具体 attempt；所有会导致无法可信记账的配置错误都必须在外呼前暴露。
  assertProviderAttempt(deps.provider, input.attempt);
  if (!Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 1) {
    throw new ProviderAttemptError(
      `provider attempt 非法：maxOutputTokens 必须是正安全整数，实际为 ${String(input.maxOutputTokens)}`
    );
  }
  const cloud = deps.provider instanceof DeepSeekProvider;
  const providerCostMultiplier = deps.providerCostMultiplier(input.attempt.providerId);
  if (!Number.isFinite(providerCostMultiplier) || providerCostMultiplier < 0) {
    throw new InvalidProviderCostMultiplierError(input.attempt.providerId, providerCostMultiplier);
  }

  // 时区解析可能访问 DB；必须在 provider 前完成。解析失败时 fail-fast，不能先消耗 token 再留下无流水调用。
  const timeZone = deps.resolveUserTimezone
    ? await deps.resolveUserTimezone(tenantCtx)
    : PERIOD_FALLBACK_TIMEZONE;
  const requestedAt = deps.clock.now();
  const periodMonth = resolvePeriodMonth(requestedAt, timeZone);
  if (cloud) {
    const attempt = input.attempt;
    if (
      input.isByok ||
      attempt.model !== FLASH_MODEL ||
      attempt.providerId !== "deepseek" ||
      input.taskKind === "writer_proposal" ||
      providerCostMultiplier <= 0 ||
      attempt.attemptNo > 2
    )
      throw new ProviderAttemptError("未登记的 DeepSeek 调用");
    const rate = resolveFlashPricing(input.modelRequested, requestedAt, deps.flashTariff);
    const reservation: GatewayReservation = {
      ...tenantCtx,
      projectId: meterCtx.projectId,
      chapterId: meterCtx.chapterId,
      callId: attempt.callId,
      requestId: input.requestId ?? input.taskId,
      attemptNo: attempt.attemptNo,
      taskId: input.taskId,
      taskKind: input.taskKind,
      traceId: input.traceId,
      provider: attempt.providerId,
      modelRequested: input.modelRequested,
      modelPlanned: attempt.model,
      periodMonth,
      requestedAt,
      tariffVersion: rate.version,
      band: rate.band,
      currency: deps.currency,
      inputRate: String(rate.inputPerToken),
      hitRate: String(rate.cacheHitPerToken),
      outputRate: String(rate.outputPerToken),
      multiplier: String(providerCostMultiplier)
    };
    return { tenantCtx, modelPricing: rate, providerCostMultiplier, periodMonth, isByok: false, reservation };
  }
  const modelPricing = resolveModelPricing(input.attempt.model, deps.pricing);

  return {
    tenantCtx,
    modelPricing,
    providerCostMultiplier,
    periodMonth,
    isByok: input.isByok ?? false
  };
}

function toProviderRequest(input: Readonly<MeteredLlmCallInput>): LlmProviderRequest {
  return {
    callId: input.attempt.callId,
    taskId: input.taskId,
    taskKind: input.taskKind,
    model: input.attempt.model,
    messages: input.messages,
    maxOutputTokens: input.maxOutputTokens
  };
}

function assertProviderResult(
  flash: boolean,
  input: Readonly<MeteredLlmCallInput>,
  result: Readonly<LlmProviderResult>
): void {
  if (result.callId !== input.attempt.callId) {
    throw new ProviderAttemptError(
      `provider 返回的 callId 不匹配：计划为 ${input.attempt.callId}，实际为 ${result.callId}`
    );
  }
  if (result.model !== input.attempt.model && !(flash && isFlashModel(result.model))) {
    throw new ProviderAttemptError(
      `provider 返回的 model 不匹配：计划为 ${input.attempt.model}，实际为 ${result.model}`
    );
  }
  const usageFields = [
    ["inputTokens", result.usage.inputTokens],
    ["outputTokens", result.usage.outputTokens],
    ["cacheHitTokens", result.usage.cacheHitTokens],
    ["cacheCreationTokens", result.usage.cacheCreationTokens]
  ] as const;
  for (const [field, value] of usageFields) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
      throw new ProviderAttemptError(
        `provider usage 非法：${field} 必须在 PostgreSQL int4 非负范围内，实际为 ${String(value)}`
      );
    }
  }
  if (result.status === "succeeded" ? result.errorCode !== null : result.errorCode === null) {
    throw new ProviderAttemptError("provider result 的 status / errorCode 组合不一致");
  }
  if (
    (result.status === "succeeded" && result.content.length === 0) ||
    (result.status === "partial_failed" && result.content.length === 0) ||
    (result.status === "failed" && result.content.length > 0)
  ) {
    throw new ProviderAttemptError("provider result 的 status / content 组合不一致");
  }
  const capacity = result.contextCapacity;
  if (
    !Number.isSafeInteger(capacity.used) ||
    capacity.used < 0 ||
    !Number.isSafeInteger(capacity.limit) ||
    capacity.limit < 1 ||
    !Number.isFinite(capacity.utilization) ||
    capacity.utilization < 0
  ) {
    throw new ProviderAttemptError("provider result 的 contextCapacity 非法");
  }
}

async function finalizeMeteredAttempt(
  deps: Readonly<MeteredLlmCallDeps>,
  meterCtx: Readonly<MeteringContext>,
  input: Readonly<MeteredLlmCallInput>,
  prepared: Readonly<PreparedMeteredAttempt>,
  result: Readonly<LlmProviderResult>
): Promise<MeteredLlmCallResult> {
  assertProviderResult(prepared.reservation !== undefined, input, result);

  // 算成本：只使用外呼前已经解析/验证并快照的实际 attempt 模型价格与 multiplier。
  const costMicrounits = computeCostMicrounits(
    result.usage,
    prepared.modelPricing,
    prepared.providerCostMultiplier
  );
  if (!Number.isSafeInteger(costMicrounits) || costMicrounits < 0) {
    throw new ProviderAttemptError(
      `provider 成本非法：costMicrounits 必须是非负安全整数，实际为 ${String(costMicrounits)}`
    );
  }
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
    modelUsed: result.model,
    status: result.status,
    isByok: prepared.isByok,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    cacheHitTokens: result.usage.cacheHitTokens,
    cacheCreationTokens: result.usage.cacheCreationTokens,
    costMicrounits,
    currency: deps.currency,
    traceId: input.traceId,
    errorCode: result.errorCode,
    periodMonth: prepared.periodMonth
  };

  let usageRecord: LlmUsageEventRecord;
  try {
    usageRecord = await deps.withTenantTransaction(prepared.tenantCtx, async (tx) => {
      const appended = await tx.usage.appendUsageEvent(usageEvent);
      // user 级 bucket：跨项目累计，projectId = null。
      await tx.usage.upsertMonthlyBucket(
        buildDelta(meterCtx, "user", null, costMicrounits, result.usage, prepared.periodMonth, deps.currency)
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
            prepared.periodMonth,
            deps.currency
          )
        );
      }
      if (prepared.reservation) {
        if (!tx.usage.gatewayAttempts) throw new ProviderAttemptError("缺少网关尝试记录");
        await tx.usage.gatewayAttempts.finish(result.callId, { usageId: appended.id });
      }
      if (input.taskKind === "writer_proposal") {
        if (!deps.writingAttempt) throw new ProviderAttemptError("缺少写作尝试");
        // 租约失效或不再是原代次时，一并回滚流水和两级月度累计。
        await deps.writingAttempt.settle(
          tx,
          appended,
          result.finishReason === "aborted" ? "error" : result.finishReason
        );
      }
      return appended;
    });
  } catch (err) {
    // 记账失败 → 阻断业务（即便 provider 已返回也视为失败）。
    throw new MeteringWriteError(err);
  }

  return {
    callId: result.callId,
    usageEventId: usageRecord.id,
    finishReason: result.finishReason,
    attemptNo: input.attempt.attemptNo,
    modelRequested: input.modelRequested,
    modelUsed: result.model,
    providerUsed: input.attempt.providerId,
    content: result.content,
    usage: result.usage,
    status: result.status,
    errorCode: result.errorCode,
    costMicrounits,
    currency: deps.currency,
    contextCapacity: result.contextCapacity,
    periodMonth: prepared.periodMonth
  };
}

export class ReleasedAttemptError extends LlmProviderError {}

// 不跨网络持有数据库事务。任何未明确提交的终态保留原占位，重启仍不能再发。
async function dispatch(
  deps: Readonly<MeteredLlmCallDeps>,
  prepared: PreparedMeteredAttempt,
  options: Readonly<LlmProviderCallOptions> | undefined,
  received: () => boolean,
  send: () => Promise<LlmProviderResult>
) {
  const r = prepared.reservation;
  if (!r) return send();
  options?.signal?.throwIfAborted();
  async function persist(reservation: GatewayReservation, rejected: boolean) {
    try {
      await deps.withTenantTransaction(prepared.tenantCtx, async (tx) => {
        const store = tx.usage.gatewayAttempts;
        if (!store) throw new ProviderAttemptError("缺少持久网关尝试记录");
        if (rejected) await store.finish(reservation.callId, { rejection: "429_not_accepted" });
        else await store.reserve(reservation);
      });
    } catch (cause) {
      throw new MeteringWriteError(cause);
    }
  }
  await persist(r, false);
  options?.signal?.throwIfAborted();
  try {
    return await send();
  } catch (error) {
    if (error instanceof NotAcceptedError && !received() && !options?.signal?.aborted) {
      await persist(r, true);
      throw new ReleasedAttemptError(error.message, error);
    }
    throw error;
  }
}

export function replayGatewayCost(row: GatewayReceipt): number | null {
  if (!row.usage) return null;
  return computeCostMicrounits(
    row.usage,
    {
      inputPerToken: Number(row.inputRate),
      cacheHitPerToken: Number(row.hitRate),
      outputPerToken: Number(row.outputRate)
    },
    Number(row.multiplier)
  );
}

export async function meteredLlmCall(
  deps: Readonly<MeteredLlmCallDeps>,
  meterCtx: Readonly<MeteringContext>,
  input: Readonly<MeteredLlmCallInput>,
  options?: Readonly<LlmProviderCallOptions>
): Promise<MeteredLlmCallResult> {
  if (input.taskKind === "writer_proposal") throw new ProviderAttemptError("候选写作只允许受管流式调用");
  const prepared = await prepareMeteredAttempt(deps, meterCtx, input);
  const request = toProviderRequest(input);
  const result = await dispatch(
    deps,
    prepared,
    options,
    () => false,
    () => (options === undefined ? deps.provider.call(request) : deps.provider.call(request, options))
  );
  return finalizeMeteredAttempt(deps, meterCtx, input, prepared, result);
}

export async function meteredLlmStream(
  deps: Readonly<MeteredLlmCallDeps>,
  meterCtx: Readonly<MeteringContext>,
  input: Readonly<MeteredLlmCallInput>,
  observer: Readonly<LlmProviderStreamObserver>,
  options?: Readonly<LlmProviderCallOptions>
): Promise<MeteredLlmCallResult> {
  const prepared = await prepareMeteredAttempt(deps, meterCtx, input);
  const request = toProviderRequest(input);
  if (input.taskKind === "writer_proposal") {
    const guard = deps.writingAttempt;
    const local = deps.provider instanceof LocalLlmProvider ? deps.provider : undefined;
    // 本机必须与登记的实际适配器和模型一致。同名 mock、远端零价或仅凭自报渠道均不放行。
    const eligible = local
      ? local.providerId === LOCAL_PROVIDER_ID && local.model === input.attempt.model
      : deps.provider instanceof MockLlmProvider && deps.provider.providerId !== LOCAL_PROVIDER_ID;
    if (
      !guard ||
      !eligible ||
      !meterCtx.projectId ||
      !meterCtx.chapterId ||
      input.attempt.attemptNo !== guard.number ||
      guard.number > 2 ||
      prepared.isByok ||
      prepared.modelPricing.inputPerToken !== 0 ||
      prepared.modelPricing.outputPerToken !== 0 ||
      (prepared.modelPricing.cacheHitPerToken ?? 0) !== 0 ||
      prepared.providerCostMultiplier !== 1 ||
      input.modelRequested !== input.attempt.model
    )
      throw new ProviderAttemptError("候选写作缺少受管尝试或计价依据");
    await guard.reserve({
      ...prepared.tenantCtx,
      projectId: meterCtx.projectId,
      chapterId: meterCtx.chapterId,
      writerTaskId: input.taskId,
      traceId: input.traceId,
      callId: input.attempt.callId,
      attemptNo: guard.number,
      provider: input.attempt.providerId,
      model: input.attempt.model,
      periodMonth: prepared.periodMonth,
      // 本机聊天模板还会附加角色和分隔符，以单槽容量作为物理上界。
      maxInputTokens:
        local?.contextTokens ??
        Math.max(
          1,
          input.messages.reduce((sum, m) => sum + Buffer.byteLength(m.content, "utf8"), 0)
        ),
      maxOutputTokens: input.maxOutputTokens
    });
    options?.signal?.throwIfAborted();
  }
  // 一旦收到正文、思考片段或终态，就不能凭一张相互矛盾的回执释放预留。
  // 单独提交这一事实，不保留片段，后续用量事务失败也不能抹去它。
  let observed: Promise<void> | undefined;
  function recordResponse() {
    if (input.taskKind === "writer_proposal" && deps.writingAttempt)
      observed ??= deps.writingAttempt.observe(input.attempt.callId);
    return observed;
  }
  let received = false;
  let streamedContent = "";
  const validatingObserver: LlmProviderStreamObserver = {
    onDelta: async (delta) => {
      received = true;
      if (delta.text.length) await recordResponse();
      if (delta.type === "content") streamedContent += delta.text;
      await observer.onDelta(delta);
    }
  };
  const result = await dispatch(
    deps,
    prepared,
    options,
    () => received,
    () =>
      options === undefined
        ? deps.provider.callStream(request, validatingObserver)
        : deps.provider.callStream(request, validatingObserver, options)
  );
  await recordResponse();
  if (result.content !== streamedContent) {
    throw new ProviderAttemptError("provider stream delta 与终态 content 不一致");
  }
  return finalizeMeteredAttempt(deps, meterCtx, input, prepared, result);
}
