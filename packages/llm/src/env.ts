/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：解析并校验 LLM Gateway provider 凭据与默认模型的环境配置。
 */

/**
 * LLM provider 环境变量的统一校验层（A.12 + TS 规范「环境变量禁止直接 process.env，必须走统一校验层」）。
 *
 * 本机模式须显式选择，单独校验回环地址、模型和窗口，排除云端凭据。
 * 未选用本机模式时，保留原有可选 DeepSeek 配置，显式 mock 排除云端渠道。
 * 工作台组合根另行限定可用的渠道。由 createLlmGateway 拒绝无可用渠道的装配。
 * 计费 `pricing` 表**不在**本 loader：单价是「官方定价」配置数据（cost.ts「不内置假价」），由组合根/调用方注入。
 */
import { z } from "zod";

import type { DeepSeekProviderConfig } from "./deepseek-provider.ts";
import { DEEPSEEK_M1_CONTEXT_LIMIT, DEFAULT_M1_DEEPSEEK_MODEL, FLASH_MODEL } from "./deepseek-models.ts";
import type { ModelId } from "./contract.ts";

// DeepSeek 新调用缺省 deepseek-flash，模拟渠道沿用旧标签。
// Flash 价表与日历由计量层显式注入。模型覆盖本身不授予调用或计费权限。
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
    { error: "必须是可解析的 http:// 或 https:// URL" }
  );

// dotenv 会把 `KEY=` 解析成空串；可选 key 在校验前归一化为空缺，其他非字符串类型仍 fail closed。
const OptionalDeepSeekApiKeySchema = z.preprocess(
  (value) => (typeof value === "string" && value.trim().length === 0 ? undefined : value),
  z.string().trim().min(1).optional()
);

// 只接受字面回环地址，不能让 URL 规范化把别名、凭据或其他路径折叠成合法端点。
export const LocalLlmConfigSchema = z.strictObject({
  baseUrl: z
    .string()
    .regex(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/v1$/u)
    .refine((value) => URL.canParse(value), "本地模型端口无效"),
  contextTokens: z.number().int().min(8193).max(1_048_576),
  model: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u)
});
export type LocalLlmConfig = z.infer<typeof LocalLlmConfigSchema>;

export const LlmEnvSchema = z.object({
  LLM_PROVIDER: z.enum(["local", "mock"]).optional(),
  LOCAL_LLM_BASE_URL: z.string().optional(),
  LOCAL_LLM_CONTEXT_TOKENS: z
    .string()
    .regex(/^[1-9][0-9]{0,6}$/u)
    .optional(),
  // 平台 DeepSeek API key（可选，见文件头）；脱敏由日志层 redact 兜底，绝不进响应体。
  DEEPSEEK_API_KEY: OptionalDeepSeekApiKeySchema,
  // 可选自定义端点（自建代理/网关）；缺省用 provider 内置官方地址。
  DEEPSEEK_BASE_URL: HttpUrlSchema.optional(),
  // 单次 DeepSeek HTTP 超时（毫秒）；缺省走 provider 内置 120s。coerce 容忍「环境变量天然是字符串」。
  DEEPSEEK_TIMEOUT_MS: z.coerce.number().int().positive().max(120_000).optional(),
  // 覆盖 M1 缺省执行模型；计价渠道只允许已确认名称（spec §10）。
  LLM_DEFAULT_MODEL: z.string().trim().min(1).max(160).optional()
});

export type LlmEnv = z.infer<typeof LlmEnvSchema>;

// Gateway 装配所需的 provider 配置：deepseek 段可空（缺 key 时为 null），defaultModel 恒有值。
export interface LlmProvidersConfig {
  readonly local?: LocalLlmConfig;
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
    LLM_PROVIDER: source["LLM_PROVIDER"],
    LOCAL_LLM_BASE_URL: source["LOCAL_LLM_BASE_URL"],
    LOCAL_LLM_CONTEXT_TOKENS: source["LOCAL_LLM_CONTEXT_TOKENS"],
    DEEPSEEK_API_KEY: source["DEEPSEEK_API_KEY"],
    DEEPSEEK_BASE_URL: source["DEEPSEEK_BASE_URL"],
    DEEPSEEK_TIMEOUT_MS: source["DEEPSEEK_TIMEOUT_MS"],
    LLM_DEFAULT_MODEL: source["LLM_DEFAULT_MODEL"]
  });
  if (env.LLM_PROVIDER === "local") {
    const local = LocalLlmConfigSchema.parse({
      baseUrl: env.LOCAL_LLM_BASE_URL,
      contextTokens: Number(env.LOCAL_LLM_CONTEXT_TOKENS),
      model: env.LLM_DEFAULT_MODEL
    });
    return { local, deepseek: null, defaultModel: local.model };
  }
  const defaultModel =
    env.LLM_DEFAULT_MODEL ??
    (env.LLM_PROVIDER !== "mock" && env.DEEPSEEK_API_KEY !== undefined
      ? FLASH_MODEL
      : DEFAULT_M1_DEEPSEEK_MODEL);

  const deepseek: DeepSeekProviderConfig | null =
    env.LLM_PROVIDER === "mock" || env.DEEPSEEK_API_KEY === undefined
      ? null
      : {
          apiKey: env.DEEPSEEK_API_KEY,
          // LLM_DEFAULT_MODEL 是 canonical M1 模型的 wire 名覆盖；两种 id 共用已确认的 M1 容量。
          contextLimits: {
            [FLASH_MODEL]: DEEPSEEK_M1_CONTEXT_LIMIT,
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
