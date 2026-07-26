/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 LLM 调用、provider attempt 与计量结果契约。
 */

/**
 * @narrative-maestro/llm 计量与流式 Gateway 契约类型（A.04 / A.12）。
 *
 * 本文件定义 provider 单 attempt、实时 delta 与可信 token/成本终态；Gateway 在这些契约之上负责
 * M1 路由和 pre-output retry。HTTP SSE DTO 仍由 API 层负责，不反向渗入 provider / 计量层。
 *
 * 分层：本包依赖 core（事务 helper + UsageRepository 契约 + domain 状态枚举）与 shared（TaskKind/标量），
 * core/shared 都不反向依赖本包（无环）。
 */
import type {
  ChapterId,
  LlmCallStatus,
  ProjectId,
  TenantContext,
  TenantId,
  UserId
} from "@narrative-maestro/core";
import type { CurrencyCode, LlmStreamErrorCode, TaskKind, UUIDv7 } from "@narrative-maestro/shared";

// ── 标识串 ───────────────────────────────────────────────────────────────────
// M1 计量把 model/provider 当字符串标识记账；Gateway 路由先选定具体值，再进入 provider 边界。
export type ModelId = string;
export type ProviderId = string;

// Gateway 在进入计量边界前必须把「本次具体尝试」钉死；provider adapter 只执行该计划，不再自行改写模型/渠道身份。
export type ProviderAttemptReason = "primary" | "retry" | "provider_switch" | "model_downgrade";

export interface ProviderAttemptPlan {
  callId: UUIDv7;
  attemptNo: number;
  reason: ProviderAttemptReason;
  model: ModelId;
  providerId: ProviderId;
}

// ── provider 实际返回的 token 计数（对齐 llm-gateway-spec §8.1 TokenUsage，camelCase domain 形状）──
export interface TokenUsage {
  // input 类 token 中**未命中缓存**的部分（DeepSeek 的 prompt_cache_miss_tokens；无 prompt 缓存的 provider 即全部 prompt token）。
  // 关键不变量：inputTokens 与 cacheHitTokens / cacheCreationTokens 三者**互不相交**——计费按
  // inputTokens×1.0 + cacheHitTokens×0.1 + cacheCreationTokens×1.0 三笔独立线项相加（见 cost.ts），
  // 故 A.12 provider adapter 绝不能把总 prompt_tokens（含命中部分）填进 inputTokens，否则命中部分会被重复计费。
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number; // DeepSeek prompt_cache_hit_tokens（× 0.1）；与 inputTokens 不相交；Kimi/GLM 记 0
  cacheCreationTokens: number; // 预留（× 1.0），与 inputTokens 不相交；M1 provider 多为 0
}

// 实时 context 容量（llm-gateway-spec §8.1）——仅随 result 返回给前端展示，G5 决议「不进 ledger」。
export interface ContextCapacity {
  used: number;
  limit: number; // 当前模型 context window
  utilization: number; // used / limit
}

// ── provider 调用接口（可 mock）──────────────────────────────────────────────
export type LlmMessageRole = "system" | "user" | "assistant" | "tool";
export interface LlmMessage {
  role: LlmMessageRole;
  content: string;
}

// 传给底层 provider 的单 attempt 请求；不含路由/重试参数，流式由 callStream + observer 表达。
export interface LlmProviderRequest {
  callId: UUIDv7; // Gateway 预生成的系统 attempt ID；provider 响应 ID 不能替代它。
  taskId: string;
  taskKind: TaskKind;
  model: ModelId; // 本次 attempt 已选定的实际调用模型（model_used）
  messages: readonly LlmMessage[];
  budgetTokens: number;
}

// provider 调用结果：成功/失败/部分失败都带 usage（失败也要尽量带已消耗 token，供「失败也记账」）。
export interface LlmProviderResult {
  callId: UUIDv7;
  providerRequestId: string | null;
  model: ModelId;
  content: string;
  usage: TokenUsage;
  status: LlmCallStatus;
  contextCapacity: ContextCapacity;
  finishReason: LlmProviderFinishReason;
  errorCode: LlmStreamErrorCode | null;
}

export type LlmProviderFinishReason =
  "stop" | "length" | "content_filter" | "tool_calls" | "insufficient_system_resource" | "error";

export type LlmProviderStreamDelta =
  | { readonly type: "content"; readonly text: string }
  | { readonly type: "thinking"; readonly text: string; readonly redacted: boolean };

export interface LlmProviderStreamObserver {
  onDelta(delta: Readonly<LlmProviderStreamDelta>): void | Promise<void>;
}

export interface LlmProviderCallOptions {
  readonly signal?: AbortSignal;
}

// 底层 provider 抽象：同步 / 流式都只执行一个物理 attempt；计量边界包在它外面。
// callStream 的 Promise 承载唯一终态 usage，普通 delta 永不夹带 usage。
export interface LlmProvider {
  readonly providerId: ProviderId; // adapter 的规范渠道身份；必须与 attempt.providerId 一致。
  call(
    request: Readonly<LlmProviderRequest>,
    options?: Readonly<LlmProviderCallOptions>
  ): Promise<LlmProviderResult>;
  callStream(
    request: Readonly<LlmProviderRequest>,
    observer: Readonly<LlmProviderStreamObserver>,
    options?: Readonly<LlmProviderCallOptions>
  ): Promise<LlmProviderResult>;
}

// ── meteredLlmCall 入参/出参 ─────────────────────────────────────────────────
// 计费归因上下文：cost 必然归属某 tenant+user；可选归属 project/chapter（章节成本必须能归到项目）。
export interface MeteringContext {
  tenantId: TenantId;
  userId: UserId;
  projectId: ProjectId | null;
  chapterId: ChapterId | null;
}

// 章节归因校验钩子：返回 chapterId 实际所属的 projectId（章节不存在 / 跨租户不可见时返回 null）。
// 注入式设计——让 meteredLlmCall 拥有「chapter ∈ project」不变量（解析出的 project 必须等于归因 project），
// 却把 DB 查询委托给调用方（通常是已持 chapter repo 的 chapter-service），meteredLlmCall 自身保持 DB 无关。
export type ResolveChapterProjectId = (
  ctx: Readonly<TenantContext>,
  chapterId: ChapterId
) => Promise<ProjectId | null>;

export interface MeteredLlmCallInput {
  taskId: string;
  taskKind: TaskKind;
  modelRequested: ModelId; // 业务最初请求模型（用于审计；可能与本次 attempt.model 不同）
  attempt: Readonly<ProviderAttemptPlan>; // Gateway 已决定的本次具体尝试；计量以它作为实际模型/渠道权威来源。
  messages: readonly LlmMessage[];
  budgetTokens: number;
  traceId: string;
  isByok?: boolean; // 默认 false（M1 用户走平台 key 池）
}

export interface MeteredLlmCallResult {
  callId: UUIDv7;
  usageEventId: UUIDv7;
  attemptNo: number;
  modelRequested: ModelId;
  modelUsed: ModelId;
  providerUsed: ProviderId;
  content: string;
  usage: TokenUsage;
  status: LlmCallStatus;
  errorCode: LlmStreamErrorCode | null;
  costMicrounits: number; // 整数微货币（¥1 = 1_000_000）
  currency: CurrencyCode;
  contextCapacity: ContextCapacity; // 仅展示，未持久化（G5）
  periodMonth: string; // 本次记账归属账期（YYYY-MM-01）
}
