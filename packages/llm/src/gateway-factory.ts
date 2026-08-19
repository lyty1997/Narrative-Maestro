/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：装配 M1 LLM Gateway 的单一工厂——按配置注册 provider、钉死默认路由并注入计量依赖。
 */

/**
 * `createLlmGateway`：Gateway 的**唯一装配点**（A.12）。
 *
 * 把「provider 实例化 + 路由选择 + 计量依赖注入」收敛到一处，让组合根（apps/api container，接线时）、dev 脚本、
 * 集成测试用**同一份装配逻辑**建 Gateway，避免各处散装 `new LlmGateway({...})` 漂移。M1 只做「DeepSeek 为主、
 * mock 为 dev/test 兜底」的极简路由；完整多 provider 路由、任务级 provider 选择留 M3。
 *
 * fail-fast 而非埋雷：既无 DeepSeek key（config.deepseek=null）又不注入 mock → 无可用 provider，装配期直接抛，
 * 绝不静默返回一个「调用即报路由未命中」的空壳，也绝不在生产悄悄降级到假 mock 流。
 *
 * pricing 不在本工厂：`metering` 参数即 `Omit<MeteredLlmCallDeps,"provider">`，已携带 pricing / providerCostMultiplier /
 * withTenantTransaction / clock 等；单价是官方定价配置数据，由调用方注入（cost.ts「不内置假价」）。
 */
import type { LlmProviderFamily } from "@narrative-maestro/shared";

import type { LlmProvider, ProviderId } from "./contract.ts";
import { DeepSeekProvider } from "./deepseek-provider.ts";
import type { LlmProvidersConfig } from "./env.ts";
import { LlmGateway } from "./gateway.ts";
import type { LlmGatewayDeps, LlmGatewayRoute } from "./gateway.ts";
import type { MeteredLlmCallDeps } from "./metered-call.ts";
import { DEEPSEEK_M1_CONTEXT_LIMIT } from "./deepseek-models.ts";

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
 * 路由策略（M1）：DeepSeek 有 key 则恒路由到 DeepSeek；否则回落到注入的 mock；两者皆无 → 抛错。
 */
export function createLlmGateway(input: Readonly<CreateLlmGatewayInput>): LlmGateway {
  const providers = new Map<ProviderId, LlmProvider>();
  let route: LlmGatewayRoute | null = null;

  if (input.config.deepseek !== null) {
    const deepseek = new DeepSeekProvider(input.config.deepseek);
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
    throw new Error(
      "无可用 LLM provider：缺 DEEPSEEK_API_KEY 且未注入 mock provider（生产环境须配置 DeepSeek key，禁止静默降级到假流）"
    );
  }

  const resolvedRoute = route;
  const configuredContextLimits = input.config.deepseek?.contextLimits ?? {};
  const contextWindowTokensByModel: Readonly<Record<string, number>> = {
    ...configuredContextLimits,
    // 无真 key、只注入 mock 时仍使用同一 canonical M1 模型容量，保证 planCall 与真 provider 行为一致。
    [input.config.defaultModel]:
      configuredContextLimits[input.config.defaultModel] ?? DEEPSEEK_M1_CONTEXT_LIMIT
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
