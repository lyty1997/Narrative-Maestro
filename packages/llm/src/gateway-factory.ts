/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：装配 M1 LLM Gateway 的单一工厂——按配置注册 provider、钉死默认路由并注入计量依赖。
 */

/**
 * `createLlmGateway`：Gateway 的**唯一装配点**（A.12）。
 *
 * 把「provider 实例化 + 路由选择 + 计量依赖注入」收敛到一处，让组合根（apps/api container，接线时）、dev 脚本、
 * 集成测试用**同一份装配逻辑**建 Gateway。M1 选定一条路由，本地模式只注册本机渠道。
 *
 * 无可用渠道或本机模式混入其他渠道时在装配期直接报错。
 *
 * pricing 不在本工厂：`metering` 参数即 `Omit<MeteredLlmCallDeps,"provider">`，已携带 pricing / providerCostMultiplier /
 * withTenantTransaction / clock 等；单价是官方定价配置数据，由调用方注入（cost.ts「不内置假价」）。
 */
import type { LlmProviderFamily } from "@narrative-maestro/shared";

import type { LlmProvider, ProviderId } from "./contract.ts";
import { DeepSeekProvider } from "./deepseek-provider.ts";
import { LocalLlmProvider } from "./local-provider.ts";
import type { LlmProvidersConfig } from "./env.ts";
import { LlmGateway } from "./gateway.ts";
import type { LlmGatewayDeps, LlmGatewayRoute } from "./gateway.ts";
import type { MeteredLlmCallDeps } from "./metered-call.ts";
import { DEEPSEEK_M1_CONTEXT_LIMIT, DEFAULT_M1_DEEPSEEK_MODEL, FLASH_MODEL } from "./deepseek-models.ts";

export interface CreateLlmGatewayInput {
  // provider 配置（通常来自 loadLlmConfigFromEnv）：deepseek 段决定是否注册真 provider。
  readonly config: LlmProvidersConfig;
  // 计量依赖（Gateway 会补上具体 provider）：pricing / providerCostMultiplier / withTenantTransaction / clock 等。
  readonly metering: Omit<MeteredLlmCallDeps, "provider">;
  // dev/test 注入的 mock provider；生产不传。缺 DeepSeek key 时以它兜底路由，让本地无 key 也能跑通链路。
  readonly mockProvider?: LlmProvider;
  // 以下透传给 LlmGateway（测试注入确定性 callId / 免真实 sleep / observer 错误回调）。
  readonly createCallId?: LlmGatewayDeps["createCallId"];
  readonly sleep?: LlmGatewayDeps["sleep"];
  readonly onObserverError?: LlmGatewayDeps["onObserverError"];
}

function registerProvider(providers: Map<ProviderId, LlmProvider>, provider: LlmProvider): void {
  if (providers.has(provider.providerId)) {
    throw new Error(
      `LLM provider ID 冲突：${provider.providerId} 已注册，禁止后注册 adapter 覆盖既有 provider`
    );
  }
  providers.set(provider.providerId, provider);
}

/**
 * 按配置装配并返回一个可直接 `callStream` 的 `LlmGateway`。
 * 本机独立装配。其他模式优先使用已配置的 DeepSeek，再选显式注入的模拟渠道。执行期间不换渠道。
 */
export function createLlmGateway(input: Readonly<CreateLlmGatewayInput>): LlmGateway {
  const providers = new Map<ProviderId, LlmProvider>();
  let route: LlmGatewayRoute | null = null;

  const { local } = input.config;
  if (local) {
    if (
      input.config.deepseek !== null ||
      input.mockProvider !== undefined ||
      input.config.defaultModel !== local.model
    ) {
      throw new Error("本机模型必须独立装配，默认模型须与登记一致");
    }
    const provider = new LocalLlmProvider(local);
    registerProvider(providers, provider);
    route = { providerId: provider.providerId, providerFamily: "local", defaultModel: local.model };
  }

  const configuredContextLimits = { ...input.config.deepseek?.contextLimits };
  if (input.config.deepseek !== null) {
    // 新旧请求名共用一个执行模型。直接装配和环境配置必须给规划层、适配器同一上限。
    const flashLimit = Math.min(
      configuredContextLimits[FLASH_MODEL] ?? DEEPSEEK_M1_CONTEXT_LIMIT,
      configuredContextLimits[DEFAULT_M1_DEEPSEEK_MODEL] ?? DEEPSEEK_M1_CONTEXT_LIMIT
    );
    configuredContextLimits[FLASH_MODEL] = flashLimit;
    configuredContextLimits[DEFAULT_M1_DEEPSEEK_MODEL] = flashLimit;
    const deepseek = new DeepSeekProvider({
      ...input.config.deepseek,
      contextLimits: configuredContextLimits
    });
    registerProvider(providers, deepseek);
    route = {
      providerId: deepseek.providerId,
      providerFamily: "deepseek",
      defaultModel: input.config.defaultModel
    };
  }

  if (input.mockProvider !== undefined) {
    registerProvider(providers, input.mockProvider);
    // 真 provider 优先；仅在无 DeepSeek 时才以 mock 兜底默认路由（?? 保证真 provider 不被覆盖）。
    route ??= {
      providerId: input.mockProvider.providerId,
      providerFamily: "mock" satisfies LlmProviderFamily,
      defaultModel: input.config.defaultModel
    };
  }

  if (route === null) {
    throw new Error("无可用 LLM provider，请检查本机模型配置、云端配置或开发用模拟渠道");
  }

  const resolvedRoute = route;
  const contextWindowTokensByModel: Readonly<Record<string, number>> = {
    ...configuredContextLimits,
    // 无真 key、只注入 mock 时仍使用同一 canonical M1 模型容量，保证 planCall 与真 provider 行为一致。
    [input.config.defaultModel]:
      local?.contextTokens ?? configuredContextLimits[input.config.defaultModel] ?? DEEPSEEK_M1_CONTEXT_LIMIT
  };
  return new LlmGateway({
    providers,
    // M1 极简路由：所有请求走同一钉死路由；model_override 由 Gateway 用 request.model ?? route.defaultModel 处理。
    resolveRoute: () => resolvedRoute,
    contextWindowTokensByModel,
    metering: input.metering,
    ...(input.createCallId === undefined ? {} : { createCallId: input.createCallId }),
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
    ...(input.onObserverError === undefined ? {} : { onObserverError: input.onObserverError })
  });
}
