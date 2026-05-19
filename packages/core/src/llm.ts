import type { ChapterId, LlmCallStatus, LlmTaskKind, ProjectId, TenantContext, TraceId } from "./types.ts";
import type { LlmUsageEventInput, TokenUsage, UsageLedger } from "./usage.ts";
import { calculateCostMicrounits, emptyUsage } from "./usage.ts";

export interface LlmMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface MeteredLlmRequest {
  readonly taskKind: LlmTaskKind;
  readonly messages: readonly LlmMessage[];
  readonly model: string;
  readonly provider: string;
  readonly projectId: ProjectId | null;
  readonly chapterId: ChapterId | null;
  readonly traceId: TraceId;
}

export interface LlmProviderResult {
  readonly status: LlmCallStatus;
  readonly text: string;
  readonly modelUsed: string;
  readonly providerUsed: string;
  readonly usage: TokenUsage;
  readonly errorCode: string | null;
}

export interface LlmProvider {
  // Provider 是“真正花钱/消耗 token 的外设驱动”。
  // mock、DeepSeek、Kimi、GLM 都实现同一个 complete 接口，上层不直接碰它们。
  complete(request: MeteredLlmRequest): Promise<LlmProviderResult>;
}

export type MeteredLlmResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly usageEventId: string;
      readonly usage: TokenUsage;
    }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly text: string;
      readonly usageEventId: string;
      readonly usage: TokenUsage;
    };

export class MeteringWriteError extends Error {
  constructor(cause: unknown) {
    super("LLM call completed but usage ledger write failed");
    this.name = "MeteringWriteError";
    this.cause = cause;
  }
}

// meteredLlmCall 是所有 LLM 调用的唯一入口。
// 类比 OS 里所有磁盘写入必须先经过 block layer：这里所有模型调用必须先经过计量层。
// 核心规则：provider 返回后，必须成功写 usage ledger；如果记账失败，本次业务调用也失败。
export async function meteredLlmCall(input: {
  readonly ctx: TenantContext;
  readonly request: MeteredLlmRequest;
  readonly provider: LlmProvider;
  readonly ledger: UsageLedger;
  readonly clock?: () => Date;
}): Promise<MeteredLlmResult> {
  const clock = input.clock ?? (() => new Date());
  let providerResult: LlmProviderResult;
  try {
    providerResult = await input.provider.complete(input.request);
  } catch (error: unknown) {
    // provider 抛异常也要折成稳定错误码，并尝试写一条失败流水。
    // 这样以后排查“模型没返回”和“模型返回但内容失败”时，都能从同一张流水表看。
    providerResult = {
      status: "failed",
      text: "",
      modelUsed: input.request.model,
      providerUsed: input.request.provider,
      usage: emptyUsage(),
      errorCode: error instanceof Error ? "llm.provider_failed" : "llm.provider_unknown_failed"
    };
  }

  const eventInput: LlmUsageEventInput = {
    // 这份 eventInput 对应数据库里的 llm_usage_events。
    // 它保存请求模型、实际模型、token、成本、traceId；后续账单和限额都从它回放。
    projectId: input.request.projectId,
    chapterId: input.request.chapterId,
    taskKind: input.request.taskKind,
    provider: providerResult.providerUsed,
    modelRequested: input.request.model,
    modelUsed: providerResult.modelUsed,
    status: providerResult.status,
    usage: providerResult.usage,
    costMicrounits: calculateCostMicrounits({
      modelUsed: providerResult.modelUsed,
      usage: providerResult.usage
    }),
    currency: "CNY",
    traceId: input.request.traceId,
    errorCode: providerResult.errorCode,
    occurredAt: clock()
  };

  let usageEventId: string;
  try {
    usageEventId = input.ledger.appendUsageEvent(input.ctx, eventInput).id;
  } catch (error: unknown) {
    // 计量失败时宁可让业务调用失败，也不能放过未记账的 LLM 消耗。
    throw new MeteringWriteError(error);
  }

  if (providerResult.status === "succeeded") {
    return {
      ok: true,
      text: providerResult.text,
      usageEventId,
      usage: providerResult.usage
    };
  }
  return {
    ok: false,
    errorCode: providerResult.errorCode ?? "llm.call_failed",
    text: providerResult.text,
    usageEventId,
    usage: providerResult.usage
  };
}

export function createMockLlmProvider(input?: {
  readonly status?: LlmCallStatus;
  readonly text?: string;
  readonly errorCode?: string | null;
}): LlmProvider {
  const status = input?.status ?? "succeeded";
  return {
    complete(request: MeteredLlmRequest): Promise<LlmProviderResult> {
      // mock provider 不连外网、不消耗真实 key，但仍返回 usage。
      // 这样测试可以验证“计量路径”而不依赖 DeepSeek/Kimi/GLM。
      const inputTokens = request.messages.reduce(
        (sum, message) => sum + Math.ceil(message.content.length / 4),
        0
      );
      const outputText = input?.text ?? "mock llm response";
      const usage: TokenUsage = {
        inputTokens,
        outputTokens: Math.ceil(outputText.length / 4),
        cacheHitTokens: 0,
        cacheCreationTokens: 0
      };
      return Promise.resolve({
        status,
        text: outputText,
        modelUsed: "mock-metered",
        providerUsed: "mock",
        usage,
        errorCode: status === "succeeded" ? null : (input?.errorCode ?? "llm.mock_failed")
      });
    }
  };
}
