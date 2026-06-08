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
  inputPerToken: number; // input 类 token（含 cache_hit / cache_creation）单价
  outputPerToken: number; // output token 单价
}

export type ModelPricingTable = Readonly<Record<ModelId, ModelPricing>>;

// 计量配置缺失（未登记模型单价）→ 抛此错，不允许「估一个价」糊弄账。
export class UnknownModelPricingError extends Error {
  readonly model: ModelId;
  constructor(model: ModelId) {
    super(`未登记模型单价，无法计费：${model}`);
    this.name = "UnknownModelPricingError";
    this.model = model;
  }
}

/** 按 token 系数 × 模型单价 × provider 加价系数折算整数微货币成本。 */
export function computeCostMicrounits(
  usage: Readonly<TokenUsage>,
  model: ModelId,
  pricing: ModelPricingTable,
  providerCostMultiplier: number
): number {
  const price = pricing[model];
  if (price === undefined) {
    throw new UnknownModelPricingError(model);
  }
  const base =
    usage.inputTokens * TOKEN_COST_COEFFICIENTS.input * price.inputPerToken +
    usage.outputTokens * TOKEN_COST_COEFFICIENTS.output * price.outputPerToken +
    usage.cacheHitTokens * TOKEN_COST_COEFFICIENTS.cacheHit * price.inputPerToken +
    usage.cacheCreationTokens * TOKEN_COST_COEFFICIENTS.cacheCreation * price.inputPerToken;
  return Math.round(base * providerCostMultiplier);
}
