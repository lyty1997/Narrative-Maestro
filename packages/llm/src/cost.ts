/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：计算 LLM token 用量对应的成本与计费单位。
 */

import { isFlashModel } from "./deepseek-models.ts";
import type { ModelId, TokenUsage } from "./contract.ts";

// 只供旧模拟价格使用。Flash 每类 token 独立计价。
export const TOKEN_COST_COEFFICIENTS = {
  input: 1.0,
  output: 1.0,
  cacheHit: 0.1,
  cacheCreation: 1.0
} as const;

// 单模型官方单价：微元/token（可为小数，末尾再 round）。
export interface ModelPricing {
  readonly inputPerToken: number;
  readonly cacheHitPerToken?: number;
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

  const fields: ModelPricingField[] = ["inputPerToken", "outputPerToken"];
  if (price.cacheHitPerToken !== undefined) fields.push("cacheHitPerToken");
  for (const field of fields) {
    const value = price[field];
    if (value === undefined || !Number.isFinite(value) || value < 0) {
      throw new InvalidModelPricingError(model, field, value ?? NaN);
    }
  }

  return {
    ...(price.cacheHitPerToken === undefined ? {} : { cacheHitPerToken: price.cacheHitPerToken }),
    inputPerToken: price.inputPerToken,
    outputPerToken: price.outputPerToken
  };
}

export interface FlashRates extends ModelPricing {
  readonly cacheHitPerToken: number;
}
export interface FlashTariff {
  readonly version: string;
  /** 北京自然日，缺日拒绝计费。周末即使调休也不按工作日高峰计。 */
  readonly calendar: Readonly<Record<string, "regular" | "holiday">>;
  readonly peak: FlashRates;
  readonly standard: FlashRates;
}

export function resolveFlashPricing(model: ModelId, at: Date, tariff?: FlashTariff) {
  if (!isFlashModel(model) || !tariff || !/^[a-zA-Z0-9._-]{1,64}$/u.test(tariff.version))
    throw new UnknownModelPricingError(model);
  const local = new Date(at.getTime() + 8 * 3_600_000);
  const day = local.toISOString().slice(0, 10);
  const kind = tariff.calendar[day];
  if (kind !== "regular" && kind !== "holiday") throw new UnknownModelPricingError(model);
  const hour = local.getUTCHours();
  const peak =
    kind === "regular" &&
    local.getUTCDay() % 6 !== 0 &&
    ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
  const band = peak ? "peak" : "standard";
  const rate = tariff[band];
  if (!Object.hasOwn(tariff, band)) throw new UnknownModelPricingError(model);
  for (const key of ["inputPerToken", "outputPerToken", "cacheHitPerToken"] as const) {
    if (!Number.isFinite(rate[key]) || rate[key] <= 0)
      throw new InvalidModelPricingError(model, key, rate[key]);
  }
  return {
    version: tariff.version,
    band,
    inputPerToken: rate.inputPerToken,
    outputPerToken: rate.outputPerToken,
    cacheHitPerToken: rate.cacheHitPerToken
  } as const;
}

// 以十进制配置的有效位计算，三类用量合计乘倍率后才舍入到微元。
function decimal(value: number) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError("非法计价数值");
  const [mantissa = "", exp = "0"] = String(value).split("e");
  const [whole = "", fraction = ""] = mantissa.split(".");
  return { n: BigInt(whole + fraction), scale: fraction.length - Number(exp) };
}

export function computeCostMicrounits(
  usage: Readonly<TokenUsage>,
  pricing: Readonly<ModelPricing>,
  providerCostMultiplier: number
): number {
  const input = decimal(pricing.inputPerToken);
  const hit =
    pricing.cacheHitPerToken === undefined
      ? { n: input.n, scale: input.scale + 1 }
      : decimal(pricing.cacheHitPerToken);
  const output = decimal(pricing.outputPerToken);
  const multiplier = decimal(providerCostMultiplier);
  const scale = Math.max(0, input.scale, hit.scale, output.scale);
  function line(count: number, rate: ReturnType<typeof decimal>) {
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("非法 token 计数");
    return BigInt(count) * rate.n * 10n ** BigInt(scale - rate.scale);
  }
  const sum =
    line(usage.inputTokens, input) +
    line(usage.cacheCreationTokens, input) +
    line(usage.outputTokens, output) +
    line(usage.cacheHitTokens, hit);
  const shift = scale + multiplier.scale;
  const divisor = 10n ** BigInt(Math.max(0, shift));
  const total = (sum * multiplier.n * 10n ** BigInt(Math.max(0, -shift)) + divisor / 2n) / divisor;
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("计价金额超出安全范围");
  return Number(total);
}
