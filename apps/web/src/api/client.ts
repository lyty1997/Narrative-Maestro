/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现显式 endpoint policy 驱动的 typed JSON/SSE 浏览器传输与统一错误边界。
 */

import {
  CONFLICT_ERROR_CODES,
  CONTENT_SAFETY_ERROR_CODES,
  ContentSafetyBlockedFailureBodySchema,
  DIRECTOR_FINAL_REPLAY_HEADER,
  DIRECTOR_FINAL_REPLAY_VALUE,
  ErrorCodeSchema,
  permitsCliGrantKey,
  SseFramingLimitsSchema,
  UuidSchema,
  type ContentSafetyBlockedTerm,
  type ErrorCode,
  type ErrorParams,
  type SseFramingLimits,
  type UUIDv7
} from "@narrative-maestro/shared";
import { z } from "zod";

import {
  AuthEpochChangedError,
  type AuthEpochCoordinator,
  type AuthEpochLease,
  type AuthTransitionCapability
} from "./auth-epoch.ts";
import { publishAuthSessionExpired } from "./auth-session-events.ts";
import { getDefaultAuthEpochCoordinator } from "./browser-auth-epoch-platform.ts";
import { workbenchFetch, isWorkbench } from "./workbench.ts";
import { getOrLoadCsrfToken, invalidateCsrfToken } from "./csrf.ts";
import { IdempotencyKeySchema, type IdempotencyKey } from "./idempotency.ts";
import { ApiPreResponseNetworkError, ApiResponseReadError } from "./transport-errors.ts";

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
export type CsrfPolicy = "required" | "none";
export type IdempotencyPolicy = "required" | "forbidden";
export type ResponseKind = "json" | "sse";

export interface EndpointPolicy {
  readonly csrf: CsrfPolicy;
  readonly idempotency: IdempotencyPolicy;
  readonly response: ResponseKind;
  readonly cliReadVersion?: 2 | 3;
}

export interface JsonEndpointPolicy extends EndpointPolicy {
  readonly response: "json";
}

export interface SseEndpointPolicy extends EndpointPolicy {
  readonly response: "sse";
}

export interface AuthControlEndpointPolicy extends JsonEndpointPolicy {
  readonly csrf: "none";
  readonly idempotency: "forbidden";
}

export interface RequestContext {
  readonly traceId: string;
  readonly signal?: AbortSignal;
}

export interface OperationIdentity extends RequestContext {
  readonly idempotencyKey: IdempotencyKey;
}

interface EndpointBase<TRequestSchema extends z.ZodType, TPolicy extends EndpointPolicy> {
  readonly method: HttpMethod;
  readonly path: (request: z.output<TRequestSchema>) => string;
  readonly requestSchema: TRequestSchema;
  readonly body?: (request: z.output<TRequestSchema>) => unknown;
  readonly policy: TPolicy;
}

export type JsonEndpointDefinition<
  TRequestSchema extends z.ZodType,
  TResponseSchema extends z.ZodType,
  TPolicy extends JsonEndpointPolicy = JsonEndpointPolicy
> = EndpointBase<TRequestSchema, TPolicy> & {
  readonly responseSchema: TResponseSchema;
  readonly eventSchema?: never;
  readonly sseFramingLimits?: never;
};

export type SseEndpointDefinition<
  TRequestSchema extends z.ZodType,
  TEventSchema extends z.ZodType,
  TPolicy extends SseEndpointPolicy = SseEndpointPolicy
> = EndpointBase<TRequestSchema, TPolicy> & {
  readonly eventSchema: TEventSchema;
  readonly sseFramingLimits: Readonly<SseFramingLimits>;
  readonly responseSchema?: never;
};

type ContextFor<TPolicy extends IdempotencyPolicy> = TPolicy extends "required"
  ? OperationIdentity
  : RequestContext & { readonly idempotencyKey?: never };

export type RequestGuard = (stage?: "preparing" | "sending") => void;

export interface EndpointRequestOptions<TRequestSchema extends z.ZodType, TPolicy extends IdempotencyPolicy> {
  readonly input: z.input<TRequestSchema>;
  readonly context: ContextFor<TPolicy>;
  /** 操作所有者可在每次实际发请求前再次检查生命周期。 */
  readonly assertActive?: RequestGuard;
}

export interface ResponseMeta {
  readonly request_id: UUIDv7;
  readonly trace_id: UUIDv7;
  readonly active_grant_id?: string | null;
}

export interface PageMeta {
  readonly cursor: string | null;
  readonly next_cursor: string | null;
  readonly limit: number;
  readonly has_more: boolean;
}

export interface JsonSuccessResponse<TData> {
  readonly data: TData;
  readonly meta: ResponseMeta;
  readonly page?: PageMeta;
}

export interface OpenSseResult<TEventSchema extends z.ZodType> {
  readonly stream: ReadableStream<Uint8Array>;
  readonly eventSchema: TEventSchema;
  readonly sseFramingLimits: Readonly<SseFramingLimits>;
}

export type ApiClientContractFailure =
  | "invalid_endpoint_definition"
  | "response_kind_mismatch"
  | "invalid_request"
  | "invalid_request_context"
  | "invalid_api_path"
  | "auth_transition_required"
  | "policy_conflict"
  | "forbidden_identity_field"
  | "non_json_body"
  | "unexpected_content_type"
  | "malformed_json"
  | "malformed_success_envelope"
  | "malformed_error_envelope"
  | "missing_sse_body";

export class ApiClientContractError extends Error {
  override readonly name = "ApiClientContractError";
  readonly reason: ApiClientContractFailure;

  constructor(reason: ApiClientContractFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

// 保留错误响应的传输状态，供调用方区分网关 5xx 与损坏的成功数据；不把未验证响应体作为业务错误。
const responseContractStatuses = new WeakMap<ApiClientContractError, number>();

export function apiContractResponseStatus(error: ApiClientContractError): number | undefined {
  return responseContractStatuses.get(error);
}

/** 暂时无法读取时，调用方仍可展示同一会话先前取得的本地内容。 */
export function isTemporaryApiReadFailure(error: unknown): boolean {
  // 成功响应若在传输途中中断，既没有可提交的数据，也没有证实旧资源消失。
  // 这里只决定旧视图能否暂留，不改变 Query 对响应体读取失败零自动重试的策略。
  if (error instanceof ApiResponseReadError && error.httpStatus >= 200 && error.httpStatus < 300) return true;
  const status =
    error instanceof ApiError || error instanceof ApiResponseReadError
      ? error.httpStatus
      : error instanceof ApiClientContractError
        ? apiContractResponseStatus(error)
        : undefined;
  return (
    error instanceof ApiPreResponseNetworkError ||
    (status !== undefined && (status >= 500 || status === 429 || status === 408))
  );
}

export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly errorCode: ErrorCode;
  readonly params: ErrorParams;
  readonly httpStatus: number;
  readonly requestId: UUIDv7;
  readonly traceId: UUIDv7;
  readonly current?: unknown;
  readonly blockedTerms?: readonly ContentSafetyBlockedTerm[];
  readonly blockedTermsTruncated?: boolean;
  /** 仅从当前 Director 消息 POST 的有效错误响应读取的持久终态证明。 */
  readonly directorFinalReplay?: true;

  constructor(
    response: Readonly<{
      errorCode: ErrorCode;
      params: ErrorParams;
      httpStatus: number;
      requestId: UUIDv7;
      traceId: UUIDv7;
      current?: unknown;
      blockedTerms?: readonly ContentSafetyBlockedTerm[];
      blockedTermsTruncated?: boolean;
      directorFinalReplay?: true;
    }>
  ) {
    super(`API request failed (${response.errorCode})`);
    this.errorCode = response.errorCode;
    this.params = response.params;
    this.httpStatus = response.httpStatus;
    this.requestId = response.requestId;
    this.traceId = response.traceId;
    if (response.current !== undefined) {
      this.current = response.current;
    }
    if (response.blockedTerms !== undefined) {
      this.blockedTerms = response.blockedTerms;
    }
    if (response.blockedTermsTruncated !== undefined) {
      this.blockedTermsTruncated = response.blockedTermsTruncated;
    }
    if (response.directorFinalReplay === true) this.directorFinalReplay = true;
  }
}

interface RuntimeEndpointDefinition {
  readonly method: HttpMethod;
  readonly path: (...request: never[]) => string;
  readonly requestSchema: z.ZodType;
  readonly body?: (...request: never[]) => unknown;
  readonly policy: EndpointPolicy;
  readonly responseSchema?: z.ZodType;
  readonly eventSchema?: z.ZodType;
  readonly sseFramingLimits?: Readonly<SseFramingLimits>;
}

const RESPONSE_META_SCHEMA = z
  .object({
    request_id: UuidSchema,
    trace_id: UuidSchema
  })
  .strict();

const PAGE_META_SCHEMA = z
  .object({
    cursor: z.string().nullable(),
    next_cursor: z.string().nullable(),
    limit: z.number().int().positive(),
    has_more: z.boolean()
  })
  .strict();

const SUCCESS_ENVELOPE_SHELL_SCHEMA = z
  .object({
    data: z.unknown(),
    meta: RESPONSE_META_SCHEMA,
    page: PAGE_META_SCHEMA.optional()
  })
  .strict();

const CLI_BOOK_PAGE_SCHEMA = SUCCESS_ENVELOPE_SHELL_SCHEMA.extend({
  page: PAGE_META_SCHEMA,
  meta: RESPONSE_META_SCHEMA.extend({ active_grant_id: UuidSchema.nullable() })
});

const ERROR_PARAM_VALUE_SCHEMA = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const ERROR_ENVELOPE_SCHEMA = z
  .object({
    error_code: ErrorCodeSchema,
    params: z.record(z.string(), ERROR_PARAM_VALUE_SCHEMA),
    request_id: UuidSchema,
    trace_id: UuidSchema,
    current: z.unknown().optional(),
    blocked_terms_truncated: z.unknown().optional(),
    blocked_terms: z.unknown().optional()
  })
  .strict();

const CSRF_RESPONSE_DATA_SCHEMA = z
  .object({
    csrf_token: z.string().min(1).max(256)
  })
  .strict();

const VALID_METHODS = new Set<HttpMethod>(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const SAFE_METHODS = new Set<HttpMethod>(["GET", "HEAD"]);
const SAME_ORIGIN_SENTINEL = "https://narrative-maestro.invalid";
const FORBIDDEN_BODY_FIELDS = new Set(["tenant_id", "user_id"]);

function contractError(reason: ApiClientContractFailure, message: string): ApiClientContractError {
  return new ApiClientContractError(reason, message);
}

function assertEndpointDefinition(definition: RuntimeEndpointDefinition): void {
  if (!VALID_METHODS.has(definition.method)) {
    throw contractError("invalid_endpoint_definition", "endpoint method 不在允许闭集");
  }
  const rawCsrfPolicy: unknown = Reflect.get(definition.policy, "csrf");
  const rawIdempotencyPolicy: unknown = Reflect.get(definition.policy, "idempotency");
  const version: unknown = Reflect.get(definition.policy, "cliReadVersion");
  const rawResponseKind: unknown = Reflect.get(definition.policy, "response");
  if (
    (version !== undefined && version !== 2 && version !== 3) ||
    (rawCsrfPolicy !== "required" && rawCsrfPolicy !== "none") ||
    (rawIdempotencyPolicy !== "required" && rawIdempotencyPolicy !== "forbidden") ||
    (rawResponseKind !== "json" && rawResponseKind !== "sse")
  ) {
    throw contractError("invalid_endpoint_definition", "endpoint policy 含闭集外取值");
  }
  const safeMethod = SAFE_METHODS.has(definition.method);
  if (safeMethod && (definition.policy.csrf === "required" || definition.policy.idempotency === "required")) {
    throw contractError("invalid_endpoint_definition", "GET/HEAD endpoint 不能要求 CSRF 或持久幂等 identity");
  }

  const hasResponseSchema = definition.responseSchema !== undefined;
  const hasEventSchema = definition.eventSchema !== undefined;
  const hasSseFramingLimits = definition.sseFramingLimits !== undefined;
  if (
    (definition.policy.response === "json" &&
      (!hasResponseSchema || hasEventSchema || hasSseFramingLimits)) ||
    (definition.policy.response === "sse" && (!hasEventSchema || hasResponseSchema || !hasSseFramingLimits))
  ) {
    throw contractError(
      "invalid_endpoint_definition",
      "JSON endpoint 只能声明 response schema；SSE endpoint 必须声明 event schema 与 framing limits"
    );
  }
  if (hasSseFramingLimits && !SseFramingLimitsSchema.safeParse(definition.sseFramingLimits).success) {
    throw contractError("invalid_endpoint_definition", "SSE endpoint framing limits 非法");
  }
  if (safeMethod && definition.body !== undefined) {
    throw contractError("invalid_endpoint_definition", "GET/HEAD endpoint 不允许声明 JSON body");
  }
}

export function defineEndpoint<
  TRequestSchema extends z.ZodType,
  TResponseSchema extends z.ZodType,
  const TPolicy extends JsonEndpointPolicy
>(
  definition: JsonEndpointDefinition<TRequestSchema, TResponseSchema, TPolicy>
): JsonEndpointDefinition<TRequestSchema, TResponseSchema, TPolicy>;
export function defineEndpoint<
  TRequestSchema extends z.ZodType,
  TEventSchema extends z.ZodType,
  const TPolicy extends SseEndpointPolicy
>(
  definition: SseEndpointDefinition<TRequestSchema, TEventSchema, TPolicy>
): SseEndpointDefinition<TRequestSchema, TEventSchema, TPolicy>;
export function defineEndpoint(definition: RuntimeEndpointDefinition): RuntimeEndpointDefinition {
  assertEndpointDefinition(definition);
  Object.freeze(definition.policy);
  if (definition.sseFramingLimits !== undefined) Object.freeze(definition.sseFramingLimits);
  return Object.freeze(definition);
}

interface PreparedContext {
  readonly traceId: UUIDv7;
  readonly signal: AbortSignal | undefined;
  readonly idempotencyKey: IdempotencyKey | undefined;
}

interface PreparedRequest {
  readonly method: HttpMethod;
  readonly path: string;
  readonly pathname: string;
  readonly bodyText: string | undefined;
  readonly context: PreparedContext;
  readonly policy: EndpointPolicy;
  readonly assertActive: RequestGuard | undefined;
}

function prepareContext(rawContext: unknown, policy: IdempotencyPolicy): PreparedContext {
  if (typeof rawContext !== "object" || rawContext === null) {
    throw contractError("invalid_request_context", "request context 必须是对象");
  }

  const allowedKeys =
    policy === "required" ? new Set(["traceId", "signal", "idempotencyKey"]) : new Set(["traceId", "signal"]);
  if (Object.keys(rawContext).some((key) => !allowedKeys.has(key))) {
    throw contractError("invalid_request_context", "request context 含 endpoint policy 未授权字段");
  }

  const traceResult = UuidSchema.safeParse(Reflect.get(rawContext, "traceId"));
  if (!traceResult.success) {
    throw contractError("invalid_request_context", "traceId 必须是合法 UUID");
  }

  const signalValue: unknown = Reflect.get(rawContext, "signal");
  if (signalValue !== undefined && !(signalValue instanceof AbortSignal)) {
    throw contractError("invalid_request_context", "signal 必须是 AbortSignal");
  }

  const hasIdempotencyKey = Object.hasOwn(rawContext, "idempotencyKey");
  if (policy === "forbidden" && hasIdempotencyKey) {
    throw contractError("policy_conflict", "该 endpoint 禁止 Idempotency-Key");
  }
  const keyResult =
    policy === "required" ? IdempotencyKeySchema.safeParse(Reflect.get(rawContext, "idempotencyKey")) : null;
  if (keyResult !== null && !keyResult.success) {
    throw contractError("policy_conflict", "该 endpoint 要求合法 Idempotency-Key");
  }

  return {
    traceId: traceResult.data,
    signal: signalValue,
    idempotencyKey: keyResult?.data
  };
}

function canonicalApiPathname(path: string): string {
  if (
    !path.startsWith("/api/") ||
    path.trim() !== path ||
    /[\u0000-\u0020\\]/u.test(path) ||
    path.includes("#")
  ) {
    throw contractError("invalid_api_path", "API path 必须是 /api/* 同源相对路径");
  }

  let normalized: URL;
  try {
    normalized = new URL(path, SAME_ORIGIN_SENTINEL);
  } catch {
    throw contractError("invalid_api_path", "API path 不是合法相对 URL");
  }
  if (normalized.origin !== SAME_ORIGIN_SENTINEL || !normalized.pathname.startsWith("/api/")) {
    throw contractError("invalid_api_path", "API path 不能逃逸 /api/* 同源边界");
  }
  const queryIndex = path.indexOf("?");
  const rawPathname = queryIndex < 0 ? path : path.slice(0, queryIndex);
  if (rawPathname !== normalized.pathname) {
    throw contractError("invalid_api_path", "API path 禁止依赖 dot-segment 等 URL 规范化别名");
  }
  return normalized.pathname;
}

function assertPathPolicy(method: HttpMethod, path: string, policy: EndpointPolicy): void {
  if (
    policy.cliReadVersion !== undefined &&
    !(
      policy.cliReadVersion === 3 &&
      method === "POST" &&
      policy.response === "json" &&
      (path === "/api/v1/cli-pair-previews" ||
        path === "/api/v1/cli-catalog-grants" ||
        /^\/api\/v1\/projects\/[^/]+\/cli-grants$/u.test(path))
    ) &&
    (method !== "GET" ||
      policy.response !== "json" ||
      !(
        path === "/api/v1/cli-catalog-grants" ||
        /^\/api\/v1\/projects\/[^/]+\/cli-grants(?:\/[^/]+)?$/u.test(path)
      ))
  )
    throw contractError("policy_conflict", "只有授权读取、预览和批准入口可以选择委托协议");
  const isWrite = !SAFE_METHODS.has(method);
  if (isWrite && path.startsWith("/api/v1/") && policy.csrf !== "required") {
    throw contractError("policy_conflict", "/api/v1/* 写请求必须显式要求 CSRF");
  }
  if (path.startsWith("/api/auth/") && policy.csrf !== "none") {
    throw contractError("policy_conflict", "/api/auth/* endpoint 必须显式声明 csrf:none");
  }
}

function assertNoServerOwnedIdentity(value: unknown, seen: WeakSet<object>): void {
  if (typeof value !== "object" || value === null) {
    return;
  }
  if (seen.has(value)) {
    throw contractError("non_json_body", "request body 不能包含循环引用");
  }
  seen.add(value);

  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_BODY_FIELDS.has(key)) {
      throw contractError("forbidden_identity_field", "request body 禁止携带 tenant_id 或 user_id");
    }
    assertNoServerOwnedIdentity(child, seen);
  }
  seen.delete(value);
}

function serializeBody(body: unknown): string | undefined {
  if (body === undefined) {
    return undefined;
  }
  assertNoServerOwnedIdentity(body, new WeakSet<object>());
  try {
    const serialized: unknown = JSON.stringify(body);
    if (typeof serialized !== "string") {
      throw contractError("non_json_body", "request body 必须可序列化为 JSON");
    }
    return serialized;
  } catch (error: unknown) {
    if (error instanceof ApiClientContractError) {
      throw error;
    }
    throw contractError("non_json_body", "request body 必须可序列化为 JSON");
  }
}

function prepareRequest<TRequestSchema extends z.ZodType, TPolicy extends EndpointPolicy>(
  endpoint: EndpointBase<TRequestSchema, TPolicy>,
  options: EndpointRequestOptions<TRequestSchema, TPolicy["idempotency"]>
): PreparedRequest {
  const runtimeEndpoint: RuntimeEndpointDefinition = endpoint;
  assertEndpointDefinition(runtimeEndpoint);

  const parsedRequest = endpoint.requestSchema.safeParse(options.input);
  if (!parsedRequest.success) {
    throw contractError("invalid_request", "endpoint request 未通过 schema 校验");
  }

  let path: string;
  let body: unknown;
  try {
    path = endpoint.path(parsedRequest.data);
    body = endpoint.body?.(parsedRequest.data);
  } catch {
    throw contractError("invalid_request", "endpoint path/body builder 执行失败");
  }
  const pathname = canonicalApiPathname(path);
  assertPathPolicy(endpoint.method, pathname, endpoint.policy);

  const context = prepareContext(options.context, endpoint.policy.idempotency);
  if (!permitsCliGrantKey(endpoint.method, path, context.idempotencyKey)) {
    throw contractError("policy_conflict", "授权操作号与请求入口不匹配");
  }
  const assertActive = options.assertActive;
  if (assertActive !== undefined && typeof assertActive !== "function") {
    throw contractError("invalid_request_context", "assertActive 必须是函数");
  }
  return {
    method: endpoint.method,
    path,
    pathname,
    bodyText: serializeBody(body),
    context,
    policy: endpoint.policy,
    assertActive
  };
}

function buildHeaders(prepared: PreparedRequest, csrfToken: string | undefined): Headers {
  const headers = new Headers();
  headers.set("Accept", prepared.policy.response === "sse" ? "text/event-stream" : "application/json");
  headers.set("X-Trace-Id", prepared.context.traceId);
  if (prepared.policy.cliReadVersion)
    headers.set("X-Maestro-Version", String(prepared.policy.cliReadVersion));
  if (prepared.bodyText !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  if (prepared.context.idempotencyKey !== undefined) {
    headers.set("Idempotency-Key", prepared.context.idempotencyKey);
  }
  if (csrfToken !== undefined) {
    headers.set("X-CSRF-Token", csrfToken);
  }
  return headers;
}

async function fetchOnce(
  prepared: PreparedRequest,
  csrfToken?: string,
  signal: AbortSignal | undefined = prepared.context.signal,
  logoutEpoch?: UUIDv7
): Promise<Response> {
  const init: RequestInit = {
    method: prepared.method,
    credentials: "include",
    headers: buildHeaders(prepared, csrfToken)
  };
  if (signal !== undefined) {
    init.signal = signal;
  }
  if (prepared.bodyText !== undefined) {
    init.body = prepared.bodyText;
  }
  prepared.assertActive?.("sending");
  return fetchBeforeResponse(prepared.path, init, logoutEpoch);
}

async function fetchBeforeResponse(
  input: string,
  init: RequestInit,
  logoutEpoch?: UUIDv7
): Promise<Response> {
  try {
    return await workbenchFetch(input, init, logoutEpoch);
  } catch (cause: unknown) {
    const signal = init.signal;
    if (signal?.aborted === true) {
      throw signal.reason instanceof Error ? signal.reason : cause;
    }
    if (cause instanceof TypeError) {
      throw new ApiPreResponseNetworkError(cause);
    }
    throw cause;
  }
}

function responseMediaType(response: Response): string {
  const contentType = response.headers.get("content-type") ?? "";
  return (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
}

type ResponseRetirementTracker = (operation: Promise<void>) => Promise<void>;

async function cancelRejectedResponseBody(response: Response, reason: unknown): Promise<void> {
  // 先把 retirement Promise 交给 owner 登记，避免 underlying cancel 同步重入 dispose 后才开始 track。
  await Promise.resolve();
  if (response.body === null || response.bodyUsed) return;
  try {
    await response.body.cancel(reason);
  } catch {
    // 响应已被拒绝；cancel 次生错误不能覆盖权威 protocol/epoch failure，但必须等待其 settle。
  }
}

async function retireRejectedResponse(
  response: Response,
  reason: unknown,
  track: ResponseRetirementTracker
): Promise<void> {
  const retirement = cancelRejectedResponseBody(response, reason);
  try {
    await track(retirement);
  } catch {
    // coordinator 可能已先 dispose；当前 Response owner 仍须亲自等待已启动的清理收敛。
    await retirement;
  }
}

async function readJsonBody(response: Response): Promise<unknown> {
  if (responseMediaType(response) !== "application/json") {
    const error = contractError(
      "unexpected_content_type",
      "JSON response 缺少 application/json Content-Type"
    );
    await cancelRejectedResponseBody(response, error);
    throw error;
  }
  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch (cause) {
    if (cause instanceof Error && cause.name === "AbortError") throw cause;
    throw new ApiResponseReadError(response.status, cause);
  }
  try {
    const parsed: unknown = JSON.parse(bodyText);
    return parsed;
  } catch {
    throw contractError("malformed_json", "response body 不是合法 JSON");
  }
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isConflictErrorCode(errorCode: ErrorCode): boolean {
  return CONFLICT_ERROR_CODES.some((candidate) => candidate === errorCode);
}

function isContentSafetyErrorCode(errorCode: ErrorCode): boolean {
  return CONTENT_SAFETY_ERROR_CODES.some((candidate) => candidate === errorCode);
}

async function apiErrorFromResponse(response: Response, directorMessageResponse = false): Promise<ApiError> {
  try {
    return await parseApiErrorFromResponse(response, directorMessageResponse);
  } catch (error: unknown) {
    if (error instanceof ApiClientContractError) responseContractStatuses.set(error, response.status);
    throw error;
  }
}

async function parseApiErrorFromResponse(
  response: Response,
  directorMessageResponse: boolean
): Promise<ApiError> {
  const rawBody = await readJsonBody(response);
  const parsed = ERROR_ENVELOPE_SCHEMA.safeParse(rawBody);
  if (!parsed.success) {
    throw contractError("malformed_error_envelope", "HTTP error envelope 未通过 schema 校验");
  }

  const body = parsed.data;
  const hasCurrent = hasOwn(body, "current");
  const hasBlockedTermsTruncated = hasOwn(body, "blocked_terms_truncated");
  const hasBlockedTerms = hasOwn(body, "blocked_terms");
  let blockedTerms: readonly ContentSafetyBlockedTerm[] | undefined;
  let blockedTermsTruncated: boolean | undefined;
  if (isConflictErrorCode(body.error_code)) {
    if (typeof body.current !== "object" || body.current === null) {
      throw contractError("malformed_error_envelope", "conflict error 必须携带 current 对象");
    }
  } else if (hasCurrent) {
    throw contractError("malformed_error_envelope", "非 conflict error 禁止携带 current");
  }

  if (isContentSafetyErrorCode(body.error_code)) {
    const contentSafetyResult = ContentSafetyBlockedFailureBodySchema.safeParse({
      error_code: body.error_code,
      params: body.params,
      blocked_terms_truncated: body.blocked_terms_truncated,
      blocked_terms: body.blocked_terms
    });
    if (!contentSafetyResult.success) {
      throw contractError("malformed_error_envelope", "content safety error 未通过专用 schema 校验");
    }
    blockedTerms = contentSafetyResult.data.blocked_terms;
    blockedTermsTruncated = contentSafetyResult.data.blocked_terms_truncated;
  } else if (hasBlockedTerms || hasBlockedTermsTruncated) {
    throw contractError(
      "malformed_error_envelope",
      "非 content safety error 禁止携带 blocked_terms_truncated / blocked_terms"
    );
  }

  return new ApiError({
    errorCode: body.error_code,
    params: body.params,
    httpStatus: response.status,
    requestId: body.request_id,
    traceId: body.trace_id,
    ...(hasCurrent ? { current: body.current } : {}),
    ...(blockedTerms === undefined ? {} : { blockedTerms }),
    ...(blockedTermsTruncated === undefined ? {} : { blockedTermsTruncated }),
    ...(directorMessageResponse &&
    response.headers.get(DIRECTOR_FINAL_REPLAY_HEADER) === DIRECTOR_FINAL_REPLAY_VALUE
      ? { directorFinalReplay: true as const }
      : {})
  });
}

/** token 读取或其他 endpoint 的错误绝不能结算 Director 消息 key。 */
function isDirectorMessageResponse(prepared: PreparedRequest): boolean {
  return (
    prepared.method === "POST" &&
    /^\/api\/v1\/projects\/[^/]+\/director\/messages$/u.test(prepared.pathname) &&
    prepared.context.idempotencyKey?.startsWith("director.message.create:") === true
  );
}

async function parseSuccessEnvelope<TResponseSchema extends z.ZodType>(
  response: Response,
  responseSchema: TResponseSchema,
  request?: PreparedRequest
): Promise<JsonSuccessResponse<z.output<TResponseSchema>>> {
  const rawBody = await readJsonBody(response);
  const bookPage =
    request?.method === "GET" &&
    request.policy.cliReadVersion !== undefined &&
    /^\/api\/v1\/projects\/[^/]+\/cli-grants$/u.test(request.pathname);
  const envelopeResult = (bookPage ? CLI_BOOK_PAGE_SCHEMA : SUCCESS_ENVELOPE_SHELL_SCHEMA).safeParse(rawBody);
  if (!envelopeResult.success || !hasOwn(envelopeResult.data, "data")) {
    throw contractError("malformed_success_envelope", "success envelope 未通过通用 schema 校验");
  }
  const dataResult = responseSchema.safeParse(envelopeResult.data.data);
  if (!dataResult.success) {
    throw contractError("malformed_success_envelope", "success data 未通过 endpoint schema 校验");
  }

  const { meta, page } = envelopeResult.data;
  return page === undefined ? { data: dataResult.data, meta } : { data: dataResult.data, meta, page };
}

async function loadCsrfToken(traceId: UUIDv7, signal: AbortSignal): Promise<string> {
  const headers = new Headers({
    Accept: "application/json",
    "X-Trace-Id": traceId
  });
  const init: RequestInit = {
    method: "GET",
    credentials: "include",
    headers,
    signal
  };
  const response = await fetchBeforeResponse("/api/auth/csrf", init);
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  const envelope = await parseSuccessEnvelope(response, CSRF_RESPONSE_DATA_SCHEMA);
  return envelope.data.csrf_token;
}

interface PolicyResponse {
  readonly response: Response;
  readonly sessionEpoch: AuthEpochLease;
  readonly epochCoordinator: AuthEpochCoordinator;
}

function sessionAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}

function sessionOperationError(error: unknown): Error {
  return error instanceof Error ? error : new Error("session operation 以非 Error 原因失败");
}

type AbandonedResultRetirer<T> = (result: T, reason: Error) => Promise<void>;

async function retireAbandonedSessionResult<T>(
  coordinator: AuthEpochCoordinator,
  result: T,
  reason: Error,
  retire: AbandonedResultRetirer<T>
): Promise<void> {
  const retirement = Promise.resolve()
    .then(() => retire(result, reason))
    .then(
      () => undefined,
      () => undefined
    );
  try {
    await coordinator.trackOperation(retirement);
  } catch {
    await retirement;
  }
}

async function waitForSessionOperation<T>(
  coordinator: AuthEpochCoordinator,
  operation: () => Promise<T>,
  signal: AbortSignal,
  retireAbandonedResult?: AbandonedResultRetirer<T>
): Promise<T> {
  let deliveryControls:
    | Readonly<{
        resolve(result: T): void;
        reject(error: Error): void;
      }>
    | undefined;
  let deliverySettled = false;
  let abandonedReason: Error | undefined;
  const delivery = new Promise<T>((resolve, reject) => {
    deliveryControls = { resolve, reject };
  });
  const controls = deliveryControls;
  if (controls === undefined) {
    throw new Error("session operation delivery 未初始化");
  }

  const onAbort = (): void => {
    if (deliverySettled) return;
    deliverySettled = true;
    abandonedReason = sessionAbortError(signal);
    controls.reject(abandonedReason);
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  // 先构造可追踪 settlement，再在下一 microtask 启动实际 I/O，封住同步重入 dispose 的登记空窗。
  const operationResult = Promise.resolve().then(() => {
    if (signal.aborted) throw sessionAbortError(signal);
    return operation();
  });
  const settlement = operationResult
    .then(
      async (result) => {
        signal.removeEventListener("abort", onAbort);
        if (abandonedReason !== undefined) {
          await retireAbandonedResult?.(result, abandonedReason);
          return;
        }
        if (deliverySettled) return;
        deliverySettled = true;
        controls.resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (deliverySettled) return;
        deliverySettled = true;
        controls.reject(sessionOperationError(error));
      }
    )
    .then(
      () => undefined,
      (error: unknown) => {
        if (deliverySettled) return;
        deliverySettled = true;
        controls.reject(sessionOperationError(error));
      }
    );
  const trackedSettlement = coordinator.trackOperation(settlement);
  const result = await delivery;
  await trackedSettlement;
  return result;
}

async function runWithinSessionEpoch<T>(
  coordinator: AuthEpochCoordinator,
  epoch: AuthEpochLease,
  operation: () => Promise<T>,
  retireAbandonedResult?: AbandonedResultRetirer<T>
): Promise<T> {
  coordinator.assertCurrent(epoch);
  let result: T;
  try {
    result = await waitForSessionOperation(coordinator, operation, epoch.signal, retireAbandonedResult);
  } catch (error: unknown) {
    coordinator.assertCurrent(epoch);
    throw error;
  }
  try {
    coordinator.assertCurrent(epoch);
  } catch (cause: unknown) {
    const error = sessionOperationError(cause);
    if (retireAbandonedResult !== undefined) {
      await retireAbandonedSessionResult(coordinator, result, error, retireAbandonedResult);
    }
    throw cause;
  }
  return result;
}

function signalForSessionEpoch(context: PreparedContext, epoch: AuthEpochLease): AbortSignal {
  return context.signal === undefined ? epoch.signal : AbortSignal.any([context.signal, epoch.signal]);
}

async function consumeResponseWithinSessionEpoch<T>(
  response: Response,
  coordinator: AuthEpochCoordinator,
  epoch: AuthEpochLease,
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await runWithinSessionEpoch(coordinator, epoch, operation);
  } catch (cause: unknown) {
    await retireRejectedResponse(response, cause, (retirement) => coordinator.trackOperation(retirement));
    throw cause;
  }
}

async function requestWithPolicy(prepared: PreparedRequest): Promise<PolicyResponse> {
  // JSON 写入和 SSE 握手共享同一个出站边界。令牌预取失败并不代表业务请求已发出。
  if (prepared.policy.csrf === "required") prepared.assertActive?.("preparing");
  if (prepared.pathname.startsWith("/api/auth/")) {
    throw contractError(
      "auth_transition_required",
      "auth lifecycle 只能在 AuthEpochCoordinator exclusive transition capability 内调用"
    );
  }

  const epochCoordinator = getDefaultAuthEpochCoordinator();
  await epochCoordinator.start();
  prepared.assertActive?.();
  const epoch = epochCoordinator.captureLease();

  if (prepared.policy.csrf === "none") {
    const requestSignal = signalForSessionEpoch(prepared.context, epoch);
    const response = await runWithinSessionEpoch(
      epochCoordinator,
      epoch,
      () => fetchOnce(prepared, undefined, requestSignal),
      cancelRejectedResponseBody
    );
    if (!response.ok) {
      throw await consumeResponseWithinSessionEpoch(response, epochCoordinator, epoch, () =>
        apiErrorFromResponse(response)
      );
    }
    return { response, sessionEpoch: epoch, epochCoordinator };
  }

  const requestSignal = signalForSessionEpoch(prepared.context, epoch);
  const firstToken = await getOrLoadCsrfToken(
    epoch,
    (epochSignal) => loadCsrfToken(prepared.context.traceId, epochSignal),
    prepared.context.signal
  );
  const firstResponse = await runWithinSessionEpoch(
    epochCoordinator,
    epoch,
    () => fetchOnce(prepared, firstToken, requestSignal),
    cancelRejectedResponseBody
  );
  if (firstResponse.ok) {
    return { response: firstResponse, sessionEpoch: epoch, epochCoordinator };
  }
  const firstError = await consumeResponseWithinSessionEpoch(firstResponse, epochCoordinator, epoch, () =>
    apiErrorFromResponse(firstResponse, isDirectorMessageResponse(prepared))
  );
  if (firstError.errorCode !== "auth.csrf_invalid") {
    throw firstError;
  }

  // 唯一透明 replay：只换 CSRF token；prepared 中的 path/body/trace/key 已在首次 fetch 前冻结。
  prepared.assertActive?.("preparing");
  invalidateCsrfToken(epoch, firstToken);
  const secondToken = await getOrLoadCsrfToken(
    epoch,
    (epochSignal) => loadCsrfToken(prepared.context.traceId, epochSignal),
    prepared.context.signal
  );
  const secondResponse = await runWithinSessionEpoch(
    epochCoordinator,
    epoch,
    () => fetchOnce(prepared, secondToken, requestSignal),
    cancelRejectedResponseBody
  );
  if (!secondResponse.ok) {
    throw await consumeResponseWithinSessionEpoch(secondResponse, epochCoordinator, epoch, () =>
      apiErrorFromResponse(secondResponse, isDirectorMessageResponse(prepared))
    );
  }
  return { response: secondResponse, sessionEpoch: epoch, epochCoordinator };
}

function fenceReadableStream(
  source: ReadableStream<Uint8Array>,
  coordinator: AuthEpochCoordinator,
  epoch: AuthEpochLease
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let finished = false;
  let released = false;
  let cancelPromise: Promise<void> | undefined;
  let removeAbortListener = (): void => undefined;

  const releaseReader = (): void => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  const cancelReader = (reason: unknown): Promise<void> => {
    if (cancelPromise !== undefined) return cancelPromise;
    // 先 memoize/track 一个 deferred shell，underlying cancel 即使同步重入 dispose 也已在快照中。
    const cancellation = Promise.resolve()
      .then(() => reader.cancel(reason))
      .then(
        () => {
          releaseReader();
        },
        () => {
          releaseReader();
        }
      );
    try {
      cancelPromise = coordinator.trackOperation(cancellation);
    } catch {
      // coordinator 已不可登记时，现有 stream owner 仍持有并等待同一个 cancellation。
      cancelPromise = cancellation;
    }
    return cancelPromise;
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const onAbort = (): void => {
        if (finished) return;
        finished = true;
        removeAbortListener();
        const error = new AuthEpochChangedError();
        controller.error(error);
        cancelPromise = cancelReader(error);
      };
      if (epoch.signal.aborted) {
        onAbort();
        return;
      }
      epoch.signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => {
        epoch.signal.removeEventListener("abort", onAbort);
      };
    },

    async pull(controller) {
      if (finished) return;
      try {
        coordinator.assertCurrent(epoch);
        const result = await waitForSessionOperation(coordinator, () => reader.read(), epoch.signal);
        // cancel 也会让悬挂的 read 返回 done，此时只有 cancelReader 可在底层取消收敛后释放锁。
        if (cancelPromise !== undefined) return;
        coordinator.assertCurrent(epoch);
        if (result.done) {
          finished = true;
          removeAbortListener();
          releaseReader();
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      } catch (cause: unknown) {
        if (finished) return;
        finished = true;
        removeAbortListener();
        const error = cause instanceof Error ? cause : new Error("SSE stream 以非 Error 原因失败");
        await cancelReader(error);
        controller.error(error);
      }
    },

    async cancel(reason) {
      if (finished) {
        await cancelPromise;
        return;
      }
      finished = true;
      removeAbortListener();
      await cancelReader(reason);
    }
  });
}

function assertResponseKind(endpoint: RuntimeEndpointDefinition, expected: ResponseKind): void {
  if (endpoint.policy.response !== expected) {
    throw contractError(
      "response_kind_mismatch",
      `transport 只接受 response:${expected} 的 endpoint definition`
    );
  }
}

async function runWithinAuthTransition<T>(
  capability: AuthTransitionCapability,
  operation: () => Promise<T>
): Promise<T> {
  capability.assertOwned();
  try {
    // Cookie-changing 控制面必须等真实 promise settle 后才能释放 exclusive locks；signal 只负责驱动 fetch 取消。
    const result = await operation();
    capability.assertOwned();
    return result;
  } catch (error: unknown) {
    capability.assertOwned();
    throw error;
  }
}

async function runWithinBusinessAuthBoundary<T>(pathname: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    // auth/me 自己是身份判定中心；只有普通业务入口观察到 401 时才触发 logout 类隔离。
    if (
      pathname !== "/api/v1/auth/me" &&
      error instanceof ApiError &&
      error.errorCode === "auth.session_expired"
    ) {
      await publishAuthSessionExpired(error);
    }
    throw error;
  }
}

export async function requestJson<
  TRequestSchema extends z.ZodType,
  TResponseSchema extends z.ZodType,
  const TPolicy extends JsonEndpointPolicy
>(
  endpoint: JsonEndpointDefinition<TRequestSchema, TResponseSchema, TPolicy>,
  options: EndpointRequestOptions<TRequestSchema, TPolicy["idempotency"]>
): Promise<JsonSuccessResponse<z.output<TResponseSchema>>> {
  assertResponseKind(endpoint, "json");
  const prepared = prepareRequest(endpoint, options);
  return runWithinBusinessAuthBoundary(prepared.pathname, async () => {
    const { response, sessionEpoch, epochCoordinator } = await requestWithPolicy(prepared);
    return consumeResponseWithinSessionEpoch(response, epochCoordinator, sessionEpoch, () =>
      parseSuccessEnvelope(response, endpoint.responseSchema, prepared)
    );
  });
}

export async function requestAuthLifecycleJson<
  TRequestSchema extends z.ZodType,
  TResponseSchema extends z.ZodType,
  const TPolicy extends AuthControlEndpointPolicy
>(
  endpoint: JsonEndpointDefinition<TRequestSchema, TResponseSchema, TPolicy>,
  options: EndpointRequestOptions<TRequestSchema, "forbidden">,
  capability: AuthTransitionCapability
): Promise<JsonSuccessResponse<z.output<TResponseSchema>>> {
  assertResponseKind(endpoint, "json");
  const prepared = prepareRequest(endpoint, options);
  if (
    prepared.method !== "POST" ||
    (capability.kind === "logout" &&
      capability.logoutReason !== "logout" &&
      capability.logoutReason !== "legacy") ||
    (capability.kind === "login"
      ? isWorkbench()
        ? prepared.pathname !== "/api/auth/login"
        : ![
            "/api/auth/dev-login",
            "/api/auth/register",
            "/api/auth/origin-activate",
            "/api/auth/origin-login"
          ].includes(prepared.pathname)
      : prepared.pathname !== "/api/auth/logout")
  ) {
    throw contractError(
      "auth_transition_required",
      "auth lifecycle capability kind 必须与 dev-login/logout path 精确匹配"
    );
  }
  const signal = AbortSignal.any(
    prepared.context.signal === undefined ? [capability.signal] : [capability.signal, prepared.context.signal]
  );
  return runWithinAuthTransition(capability, async () => {
    const response = await fetchOnce(
      prepared,
      undefined,
      signal,
      capability.kind === "logout" ? capability.epochId : undefined
    );
    try {
      if (!response.ok) {
        throw await apiErrorFromResponse(response);
      }
      return await parseSuccessEnvelope(response, endpoint.responseSchema);
    } catch (cause: unknown) {
      await cancelRejectedResponseBody(response, cause);
      throw cause;
    }
  });
}

export async function requestAuthReconcileJson<
  TRequestSchema extends z.ZodType,
  TResponseSchema extends z.ZodType,
  const TPolicy extends AuthControlEndpointPolicy
>(
  endpoint: JsonEndpointDefinition<TRequestSchema, TResponseSchema, TPolicy>,
  options: EndpointRequestOptions<TRequestSchema, "forbidden">,
  capability: AuthTransitionCapability
): Promise<JsonSuccessResponse<z.output<TResponseSchema>>> {
  assertResponseKind(endpoint, "json");
  const prepared = prepareRequest(endpoint, options);
  if (prepared.method !== "GET" || prepared.pathname !== "/api/v1/auth/me") {
    throw contractError("auth_transition_required", "auth reconcile capability 只允许 GET /api/v1/auth/me");
  }
  const signal = AbortSignal.any(
    prepared.context.signal === undefined ? [capability.signal] : [capability.signal, prepared.context.signal]
  );
  return runWithinAuthTransition(capability, async () => {
    const response = await fetchOnce(prepared, undefined, signal);
    try {
      if (!response.ok) {
        throw await apiErrorFromResponse(response);
      }
      return await parseSuccessEnvelope(response, endpoint.responseSchema);
    } catch (cause: unknown) {
      await cancelRejectedResponseBody(response, cause);
      throw cause;
    }
  });
}

export async function openSse<
  TRequestSchema extends z.ZodType,
  TEventSchema extends z.ZodType,
  const TPolicy extends SseEndpointPolicy
>(
  endpoint: SseEndpointDefinition<TRequestSchema, TEventSchema, TPolicy>,
  options: EndpointRequestOptions<TRequestSchema, TPolicy["idempotency"]>
): Promise<OpenSseResult<TEventSchema>> {
  assertResponseKind(endpoint, "sse");
  const prepared = prepareRequest(endpoint, options);
  return runWithinBusinessAuthBoundary(prepared.pathname, async () => {
    const { response, sessionEpoch, epochCoordinator } = await requestWithPolicy(prepared);
    let handedOff = false;
    try {
      epochCoordinator.assertCurrent(sessionEpoch);
      if (responseMediaType(response) !== "text/event-stream") {
        throw contractError(
          "unexpected_content_type",
          "SSE success response 缺少 text/event-stream Content-Type"
        );
      }
      if (response.body === null) {
        throw contractError("missing_sse_body", "SSE success response 缺少 byte stream");
      }
      const eventSchema = endpoint.eventSchema;
      const sseFramingLimits = endpoint.sseFramingLimits;
      epochCoordinator.assertCurrent(sessionEpoch);
      const stream = fenceReadableStream(response.body, epochCoordinator, sessionEpoch);
      handedOff = true;
      return { stream, eventSchema, sseFramingLimits };
    } catch (cause: unknown) {
      if (!handedOff) {
        await retireRejectedResponse(response, cause, (operation) =>
          epochCoordinator.trackOperation(operation)
        );
      }
      throw cause;
    }
  });
}

export { AuthEpochChangedError as CsrfSessionEpochChangedError };
