/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义核心领域错误、冲突快照与稳定失败语义。
 */

/**
 * core 层域错误基类（§10 错误映射 / §7.2 幂等失败分类）。
 *
 * 分层动机：core 传输无关，**不依赖** apps/api 的 `AppError`（那是 HTTP 边界的行为类）。core 只携带稳定的
 * shared `ErrorCode` + params + httpStatus；apps/api 边界把 `DomainError` 映射成 `AppError` → 全局 onError。
 * 这与 `repositories/pg/errors.ts` 的轻量 `RepositoryConflictError` 同源思路（携 code，由边界映射），
 * 但 `DomainError` 多带 params / httpStatus / 幂等终态语义，覆盖 service facade 的业务拒绝场景。
 */
import { ContentSafetyBlockedFailureBodySchema, ERROR_HTTP_STATUS } from "@narrative-maestro/shared";
import type {
  ConflictErrorCode,
  ContentSafetyBlockedErrorCode,
  ContentSafetyBlockedSnapshot,
  ContentSafetyBlockedTerm,
  ContentSafetySeverity,
  ContentSafetySource,
  ErrorCode,
  ErrorParams
} from "@narrative-maestro/shared";

// DomainError 构造选项：httpStatus 缺省取 ERROR_HTTP_STATUS[code]（单源，避免与 shared 状态表漂移）。
export interface DomainErrorOptions {
  // 仅落日志/调试的人读消息；绝不进 HTTP 响应体（响应只暴露 code + params）。
  readonly message?: string;
  // 覆盖默认 HTTP status（同一 code 在不同上下文取不同状态码；M1 一般不传）。
  readonly httpStatus?: number;
  readonly params?: ErrorParams;
  // 幂等失败分类（§7.2）：true=确定性业务拒绝 → 记 failed_final（同 key 后续 replay 原失败）；
  // false=未预期/瞬时失败 → 记 failed_retryable（同 key 可重试，不永久占用）。缺省 true。
  readonly idempotencyFinal?: boolean;
  readonly cause?: unknown;
}

export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly params: ErrorParams;
  readonly idempotencyFinal: boolean;

  constructor(code: ErrorCode, opts: Readonly<DomainErrorOptions> = {}) {
    // cause 仅在提供时传入（exactOptionalPropertyTypes 下不可传 undefined 的 cause）。
    super(opts.message ?? code, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "DomainError";
    this.code = code;
    this.httpStatus = opts.httpStatus ?? ERROR_HTTP_STATUS[code];
    this.params = opts.params ?? {};
    this.idempotencyFinal = opts.idempotencyFinal ?? true;
  }
}

/**
 * 需要向调用方返回服务端当前值快照的乐观锁冲突。
 *
 * 与普通 `DomainError` 分型，确保 `ConflictErrorCode` 的正常生产路径无法漏掉 `current`；幂等 UoW 会把
 * `code + params + current` 一起冻结为失败终态，API 边界再翻译成带 `current` 的 ConflictError。
 */
export class ConflictDomainError<C extends ConflictErrorCode> extends DomainError {
  override readonly code: C;
  readonly current: unknown;

  constructor(code: C, current: unknown, opts: Readonly<Omit<DomainErrorOptions, "idempotencyFinal">> = {}) {
    super(code, { ...opts, idempotencyFinal: true });
    this.name = "ConflictDomainError";
    this.code = code;
    this.current = current;
  }
}

/** 可替换 ContentSafetyService 返回了不符合共享契约的结果；确定性 adapter 缺陷不得放行或无限重试。 */
export class ContentSafetyResultContractError extends Error {
  constructor(cause: unknown) {
    super("ContentSafetyService 返回结果不符合共享契约", { cause });
    this.name = "ContentSafetyResultContractError";
  }
}

/**
 * 内容合规确定性拒绝：除普通标量 params 外携带首次扫描的命中快照，供 UoW 冻结及 API 高亮响应。
 * 正文不进入本错误；调用方只能传已由 ContentSafetyResultSchema 校验的有界快照与真实 count/severity。
 *
 * `errorCode` 区分拦截语境（#99）：publish / L1 用默认 `content_safety.blocked`；revert 用
 * `content_safety.revert_blocked`——命中词在目标历史版本里、用户无法"编辑该版本"，前端据码渲染
 * "改选其他版本 / 从当前正文重编发布"引导。两者复用同一 blocked_terms 高亮封套，仅 code 不同。
 */
export class ContentSafetyDomainError extends DomainError {
  // 收窄 code 到内容安全子集（镜像 ConflictDomainError.code）：边界翻译据此把语境码带给 ContentSafetyError，
  // 无需 as 断言即可分流前端引导文案。构造器内显式重赋（同 ConflictDomainError 模式）。
  override readonly code: ContentSafetyBlockedErrorCode;
  readonly source: ContentSafetySource;
  readonly severity: ContentSafetySeverity;
  readonly blockedTermsCount: number;
  readonly blockedTermsTruncated: boolean;
  readonly blockedTerms: readonly ContentSafetyBlockedTerm[];

  constructor(
    source: ContentSafetySource,
    snapshot: Readonly<ContentSafetyBlockedSnapshot>,
    errorCode: ContentSafetyBlockedErrorCode = "content_safety.blocked"
  ) {
    // 构造时再守一次专用 wire schema：未来 L1 / 云安全 adapter 即使绕过当前 publish parser，仍不能
    // 生成空命中、重复 term、非法位置或 count/severity/truncated 漂移的终态快照。
    const parsedBody = ContentSafetyBlockedFailureBodySchema.safeParse({
      error_code: errorCode,
      params: {
        source,
        severity: snapshot.severity,
        blocked_terms_count: snapshot.blocked_terms_count
      },
      blocked_terms_truncated: snapshot.blocked_terms_truncated,
      blocked_terms: snapshot.blocked_terms
    });
    if (!parsedBody.success) {
      throw new ContentSafetyResultContractError(parsedBody.error);
    }
    const body = parsedBody.data;
    const frozenTerms = body.blocked_terms.map((blocked) =>
      Object.freeze({
        ...blocked,
        positions: Object.freeze(blocked.positions.map((position) => Object.freeze({ ...position })))
      })
    );
    // super 的 code 取校验后的 body.error_code（与 httpStatus 单源自 ERROR_HTTP_STATUS，两码同为 422）。
    super(body.error_code, {
      params: body.params,
      idempotencyFinal: true
    });
    this.name = "ContentSafetyDomainError";
    this.code = body.error_code; // 显式重赋以落定收窄后的 code 类型（super 已按同值赋 base code）。
    this.source = body.params.source;
    this.severity = body.params.severity;
    this.blockedTermsCount = body.params.blocked_terms_count;
    this.blockedTermsTruncated = body.blocked_terms_truncated;
    this.blockedTerms = Object.freeze(frozenTerms);
  }
}

/**
 * 幂等：相同作用域 + key + request_hash 的请求仍在执行（前一次 processing 未超时）。
 * 由 withIdempotentUnitOfWork 在 begin 返回 in_progress 时抛出（§10 → 409）。
 */
export class IdempotencyInProgressError extends DomainError {
  constructor() {
    super("request.idempotency_in_progress", {
      message: "幂等：相同作用域 + key + request_hash 的请求仍在执行中"
    });
  }
}

/**
 * 幂等：相同作用域 + key 被**不同** request_hash 复用（同一意图号被拿去发不同参数的写）。
 * 由 withIdempotentUnitOfWork 在 begin 返回 conflict 时抛出（§10 → 409），不执行业务。
 */
export class IdempotencyConflictError extends DomainError {
  constructor() {
    super("request.idempotency_conflict", {
      message: "幂等：相同作用域 + key 被不同 request_hash 复用"
    });
  }
}

/**
 * 幂等成功结果的确定性投影失败。`resourceIdOf` 与 `toSnapshot` 都在 tx2 的成功终态边界内执行；任一抛错都
 * 必须回滚 tx2、响亮上报并冻结为 final `system.unknown`，不能当成瞬时错误反复重跑业务写。
 */
export class IdempotencyResultProjectionError extends Error {
  constructor(
    readonly projection: "resourceIdOf" | "toSnapshot",
    cause: unknown
  ) {
    super(`幂等成功结果投影失败：${projection} 违反纯函数契约抛错（详见 cause）`, { cause });
    this.name = "IdempotencyResultProjectionError";
  }
}

/**
 * 幂等 UoW 的 `toSnapshot`（domain→JSON 快照）序列化失败（§7.2「toSnapshot 失败分类」，#8）。
 *
 * 契约约定 `toSnapshot` 是**纯函数**（无 IO、确定性的形状映射），故它抛错必是**确定性映射 bug**
 * （意外 null / 不可序列化字段 / mapper 自身缺陷），重试必再抛。UoW 用本错误替代裸抛，使 classifyFailure
 * 把它归 `failed_final`（而非未预期错误默认的 `failed_retryable`，避免「本应成功的写被回滚 + 确定性 bug 被判可重试」的重试风暴）。
 *
 * **独立于 `DomainError`**：它不是 service facade 的「业务拒绝」，而是内部序列化缺陷——语义上属未预期内部
 * 错误的确定性子类，对外仍以 `system.unknown` / 500 呈现（不泄露内部映射细节）；抛出前由 UoW 经
 * `onBackgroundError("idempotency.toSnapshot", cause)` 响亮上报（不埋雷）。原始 mapper 错误挂在 `cause` 上供排查。
 */
export class SnapshotSerializationError extends IdempotencyResultProjectionError {
  constructor(cause: unknown) {
    super("toSnapshot", cause);
    this.name = "SnapshotSerializationError";
  }
}

/**
 * 需要恢复身份的幂等记录缺少或损坏 operation_context。
 *
 * 此时无法证明外部副作用对应哪个资源身份，重新生成会把同一用户意图分叉到第二个仓库/资源。它属于确定性的
 * 持久化不变量损坏：UoW 响亮上报并冻结为 final system.unknown，禁止归入 retryable 形成无限重试。
 */
export class IdempotencyOperationContextError extends Error {
  constructor(cause: unknown) {
    super("幂等 operation_context 缺失或非法，无法安全恢复外部副作用身份", { cause });
    this.name = "IdempotencyOperationContextError";
  }
}

/**
 * operation_context 指向的主资源已经存在，但其组成、原始命令字段或创建事件无法证明是首次提交的精确结果。
 *
 * 这是确定性的持久化不变量冲突：继续执行会重插主键，调用/删除外部资源则可能扩大损坏范围。UoW 必须响亮
 * 上报并冻结 final system.unknown，交人工依据审计证据对账；不得把它当瞬时失败无限重试。
 */
export class IdempotencyCommittedResultMismatchError extends Error {
  constructor(
    readonly operationType: string,
    readonly resourceId: string,
    readonly reason: string
  ) {
    super(`幂等已提交结果与恢复契约不匹配：${operationType}/${resourceId}（${reason}）`);
    this.name = "IdempotencyCommittedResultMismatchError";
  }
}

/** Repository 幂等状态 CAS 未命中后，行缺失或停留在非法非终态。 */
export class IdempotencyStateTransitionError extends Error {
  constructor(
    readonly transition: string,
    readonly recordId: string,
    readonly currentStatus: string | null
  ) {
    super(`幂等状态转移不变量失败：${transition}，record=${recordId}，current=${currentStatus ?? "missing"}`);
    this.name = "IdempotencyStateTransitionError";
  }
}

/**
 * 允许长任务把“HTTP 已经是 200 后才确定的终态失败”冻结为专用业务快照。
 *
 * 普通 DomainError 仍由 UoW 投影成 HTTP error body；只有 Writer SSE 这类响应模式需要携带完整的
 * terminal snapshot。responseBody 必须由调用方的确定性 wire mapper 产出，正文不得进入其中。
 */
export class IdempotencyFailureSnapshotError extends Error {
  constructor(
    readonly final: boolean,
    readonly responseStatus: number,
    readonly responseBody: unknown,
    readonly errorCode: string,
    cause?: unknown
  ) {
    super(`幂等操作以专用终态快照失败：${errorCode}`, cause === undefined ? undefined : { cause });
    this.name = "IdempotencyFailureSnapshotError";
  }
}
