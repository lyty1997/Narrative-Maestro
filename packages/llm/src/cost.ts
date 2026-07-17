/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：计算 LLM token 用量对应的成本与计费单位。
 */

/**
 * 计量成本计算（A.04）。系数表来自 `docs/cross-cutting/quota-billing.md §1`；
 * 模型单价是配置数据（由 caller / A.12 路由层供给正式价），本文件只持有「公式」，不内置假价。
 *
 * 公式：cost_microunits = round( Σ(tokenᵢ × 系数ᵢ × 单价ᵢ) × provider_cost_multiplier )
 *   - 金额整数化：¥1 = 1_000_000 microunits，禁止 float 落库（中间用 number 计算，末尾 round 取整）。
 *   - cache_hit / cache_creation 都是 input 侧 token，单价走 inputPerToken，仅系数不同。
 *   - 关键不变量：inputTokens / cacheHitTokens / cacheCreationTokens 三者**互不相交**（契约见 contract.ts TokenUsage）。
 *     公式按三笔独立线项相加，故 provider adapter 必须保证 inputTokens 已剔除缓存命中部分（DeepSeek 取 prompt_cache_miss_tokens，
 *     而非 prompt_tokens 总量），否则命中 token 会被同时按 ×1.0 与 ×0.1 计两遍 → 超额计费。
 */
import type { ModelId, TokenUsage } from "./contract.ts";

// token 计费系数（quota-billing §1）。cache_hit 仅 DeepSeek 命中时 < 1；cache_creation 预留 × 1.0。
export const TOKEN_COST_COEFFICIENTS = {
  input: 1.0,
  output: 1.0,
  cacheHit: 0.1,
  cacheCreation: 1.0
} as const;

// 单模型官方单价：微元/token（可为小数，末尾再 round）。
export interface ModelPricing {
  readonly inputPerToken: number; // input 类 token（含 cache_hit / cache_creation）单价
  readonly outputPerToken: number; // output token 单价
}

export type ModelPricingTable = Readonly<Record<ModelId, Readonly<ModelPricing>>>;

// 计量配置缺失（未登记模型单价）→ 抛此错，不允许「估一个价」糊弄账。
export class UnknownModelPricingError extends Error {
  readonly model: ModelId;
  constructor(model: ModelId) {
    super(`未登记模型单价，无法计费：${model}`);
    this.name = "UnknownModelPricingError";
    this.model = model;
  }
}

export type ModelPricingField = keyof ModelPricing;

// 已登记但值非法也必须在 provider 外呼前失败，禁止把 NaN / Infinity / 负价格带入账本。
export class InvalidModelPricingError extends Error {
  readonly model: ModelId;
  readonly field: ModelPricingField;
  readonly value: number;

  constructor(model: ModelId, field: ModelPricingField, value: number) {
    super(`模型单价非法：${model}.${field} 必须是有限非负数，实际为 ${String(value)}`);
    this.name = "InvalidModelPricingError";
    this.model = model;
    this.field = field;
    this.value = value;
  }
}

/**
 * 在 provider 外呼前解析并校验实际 attempt 的价格，返回与配置表脱钩的只读快照。
 * 后续成本计算只接收此快照，因此 UnknownModelPricingError 不会延迟到 token 已消耗之后才抛。
 */
export function resolveModelPricing(model: ModelId, pricing: ModelPricingTable): Readonly<ModelPricing> {
  const price = pricing[model];
  if (price === undefined) {
    throw new UnknownModelPricingError(model);
  }

  const fields = ["inputPerToken", "outputPerToken"] as const;
  for (const field of fields) {
    const value = price[field];
    if (!Number.isFinite(value) || value < 0) {
      throw new InvalidModelPricingError(model, field, value);
    }
  }

  return {
    inputPerToken: price.inputPerToken,
    outputPerToken: price.outputPerToken
  };
}

/** 按 token 系数 × 模型单价 × provider 加价系数折算整数微货币成本。 */
export function computeCostMicrounits(
  usage: Readonly<TokenUsage>,
  pricing: Readonly<ModelPricing>,
  providerCostMultiplier: number
): number {
  const base =
    usage.inputTokens * TOKEN_COST_COEFFICIENTS.input * pricing.inputPerToken +
    usage.outputTokens * TOKEN_COST_COEFFICIENTS.output * pricing.outputPerToken +
    usage.cacheHitTokens * TOKEN_COST_COEFFICIENTS.cacheHit * pricing.inputPerToken +
    usage.cacheCreationTokens * TOKEN_COST_COEFFICIENTS.cacheCreation * pricing.inputPerToken;
  return Math.round(base * providerCostMultiplier);
}
