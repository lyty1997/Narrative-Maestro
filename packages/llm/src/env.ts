/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：解析并校验 LLM Gateway provider 凭据与默认模型的环境配置。
 */

/**
 * LLM provider 环境变量的统一校验层（A.12 + TS 规范「环境变量禁止直接 process.env，必须走统一校验层」）。
 *
 * 角色：M1 用 DeepSeek OpenAI-compatible 作真实 provider，凭据（API key / base URL / 超时）在系统边界用 zod
 * 校验、收窄成强类型 `LlmProvidersConfig`；调用方（apps/api 组合根 / dev 脚本 / 测试）把 process.env 整包传进来，
 * 让 process.env 的读取只发生在边界、且必经校验。
 *
 * 与 Gitea/DB loader 的关键差异——DeepSeek key **可选**：
 *   - 有 key → deepseek 段非空，Gateway 路由到真 provider。
 *   - 无 key → deepseek 段为 null；本 loader **不** fail-fast（issue #17 明确「key 未就绪可先用 mock 开工」）。
 *     缺 key 时能不能建 Gateway，交给 `createLlmGateway`：注入了 mock 就走 mock（dev/test），否则装配期报错
 *     （生产必须配 key，不静默降级到假流——见 gateway-factory.ts 的 fail-fast）。
 * 计费 `pricing` 表**不在**本 loader：单价是「官方定价」配置数据（cost.ts「不内置假价」），由组合根/调用方注入。
 */
import { z } from "zod";

import type { DeepSeekProviderConfig } from "./deepseek-provider.ts";
import { DEEPSEEK_M1_CONTEXT_LIMIT, DEFAULT_M1_DEEPSEEK_MODEL } from "./deepseek-models.ts";
import type { ModelId } from "./contract.ts";

// M1 缺省执行模型：请求未带 model_override 时路由用。取 llm-gateway-spec §10 的 canonical model `deepseek-v4-flash`
// （与 §6.2 默认路由表、计量 pricing 表登记的模型 id 单源对齐）。对应单价须由组合根在 pricing 表登记
// （缺登记 → meteredLlmStream 在外呼前 UnknownModelPricingError fail-fast，绝不估价糊账）；真 DeepSeek API smoke 时
// 若 canonical id 与官方模型名不一致，用 `LLM_DEFAULT_MODEL` 覆盖成真实 API 模型名。
// DeepSeek base URL 校验：可解析的 http(s):// 串（缺省走 provider 内置 https://api.deepseek.com）。
// 复用 gitea env.ts 的 refine 口径，不用 z.url()，保证「无法被 URL 解析」显式转成校验失败而非静默吞。
const HttpUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        const protocol = new URL(value).protocol;
        return protocol === "http:" || protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "必须是可解析的 http:// 或 https:// URL" }
  );

// dotenv 会把 `KEY=` 解析成空串；可选 key 在校验前归一化为空缺，其他非字符串类型仍 fail closed。
const OptionalDeepSeekApiKeySchema = z.preprocess(
  (value) => (typeof value === "string" && value.trim().length === 0 ? undefined : value),
  z.string().trim().min(1).optional()
);

export const LlmEnvSchema = z.object({
  // 平台 DeepSeek API key（可选，见文件头）；脱敏由日志层 redact 兜底，绝不进响应体。
  DEEPSEEK_API_KEY: OptionalDeepSeekApiKeySchema,
  // 可选自定义端点（自建代理/网关）；缺省用 provider 内置官方地址。
  DEEPSEEK_BASE_URL: HttpUrlSchema.optional(),
  // 单次 DeepSeek HTTP 超时（毫秒）；缺省走 provider 内置 120s。coerce 容忍「环境变量天然是字符串」。
  DEEPSEEK_TIMEOUT_MS: z.coerce.number().int().positive().max(120_000).optional(),
  // 覆盖 M1 缺省执行模型；缺省 deepseek-v4-flash（spec §10 canonical）。
  LLM_DEFAULT_MODEL: z.string().trim().min(1).max(160).optional()
});

export type LlmEnv = z.infer<typeof LlmEnvSchema>;

// Gateway 装配所需的 provider 配置：deepseek 段可空（缺 key 时为 null），defaultModel 恒有值。
export interface LlmProvidersConfig {
  readonly deepseek: DeepSeekProviderConfig | null;
  readonly defaultModel: ModelId;
}

/**
 * 从环境变量来源（通常是 process.env）校验并构造 `LlmProvidersConfig`。
 * 校验失败抛 zod ZodError（由上层启动流程捕获并打印缺失/非法项）。缺 DEEPSEEK_API_KEY **不**报错，返回 deepseek=null。
 */
export function loadLlmConfigFromEnv(
  source: Readonly<Record<string, string | undefined>>
): LlmProvidersConfig {
  const env = LlmEnvSchema.parse({
    DEEPSEEK_API_KEY: source["DEEPSEEK_API_KEY"],
    DEEPSEEK_BASE_URL: source["DEEPSEEK_BASE_URL"],
    DEEPSEEK_TIMEOUT_MS: source["DEEPSEEK_TIMEOUT_MS"],
    LLM_DEFAULT_MODEL: source["LLM_DEFAULT_MODEL"]
  });
  const defaultModel = env.LLM_DEFAULT_MODEL ?? DEFAULT_M1_DEEPSEEK_MODEL;

  const deepseek: DeepSeekProviderConfig | null =
    env.DEEPSEEK_API_KEY === undefined
      ? null
      : {
          apiKey: env.DEEPSEEK_API_KEY,
          // LLM_DEFAULT_MODEL 是 canonical M1 模型的 wire 名覆盖；两种 id 共用已确认的 M1 容量。
          contextLimits: {
            [DEFAULT_M1_DEEPSEEK_MODEL]: DEEPSEEK_M1_CONTEXT_LIMIT,
            [defaultModel]: DEEPSEEK_M1_CONTEXT_LIMIT
          },
          // exactOptionalPropertyTypes：可选属性「要么不存在，要么是确定值」，故条件展开而非赋 undefined。
          ...(env.DEEPSEEK_BASE_URL !== undefined ? { baseUrl: env.DEEPSEEK_BASE_URL } : {}),
          ...(env.DEEPSEEK_TIMEOUT_MS !== undefined ? { timeoutMs: env.DEEPSEEK_TIMEOUT_MS } : {})
        };

  return {
    deepseek,
    defaultModel
  };
}
