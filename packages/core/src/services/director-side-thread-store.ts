/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以 Valkey Lua 原子脚本实现 Director 临时旁路线程、消息账本与发布 fencing。
 */

import { z } from "zod";

import {
  ContentSafetyBlockedTermSchema,
  ErrorCodeSchema,
  IsoDateSchema,
  UuidSchema,
  type ContentSafetyBlockedTerm,
  type ErrorCode,
  type ErrorParams,
  type UUIDv7
} from "@narrative-maestro/shared";

import type { ValkeyClient } from "../adapters/valkey/client.ts";
import type { ConversationId, ConversationMessageId, ProjectId, TenantId, UserId } from "../context.ts";
import { DIRECTOR_SIDE_TURN_LEASE_TTL_MS, type DirectorSideTurnLease } from "./director-side-turn-lease.ts";

export const DIRECTOR_SIDE_IDLE_TTL_MS = 30 * 60 * 1_000;
export const DIRECTOR_SIDE_HARD_TTL_MS = 2 * 60 * 60 * 1_000;
export const DIRECTOR_SIDE_MAX_LOGICAL_MESSAGES = 8;
export const DIRECTOR_SIDE_MAX_ATTEMPTS = 3;
export const DIRECTOR_SIDE_MAX_PAIRS = 8;

const HashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const ScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const ErrorParamsSchema = z.record(z.string(), ScalarSchema);

const StoredFailureSchema = z
  .object({
    error_code: ErrorCodeSchema,
    params: ErrorParamsSchema,
    safety_source: z.enum(["chat_input", "inspiration"]).optional(),
    blocked_terms_truncated: z.boolean().optional(),
    blocked_terms: z.array(ContentSafetyBlockedTermSchema).optional()
  })
  .strict();

const StoredSideMessageSchema = z
  .object({
    id: UuidSchema,
    sequence: z.number().int().positive().max(16),
    role: z.enum(["user", "director"]),
    content: z.string(),
    client_message_id: UuidSchema.nullable(),
    task_id: UuidSchema,
    reply_to_message_id: UuidSchema.nullable(),
    created_at: IsoDateSchema
  })
  .strict();

const StoredOperationSchema = z
  .object({
    client_message_id: UuidSchema,
    request_hash: HashSchema,
    attempt_count: z.number().int().nonnegative().max(DIRECTOR_SIDE_MAX_ATTEMPTS),
    status: z.enum(["processing", "succeeded", "failed_final", "failed_retryable"]),
    user_message_id: UuidSchema.optional(),
    director_message_id: UuidSchema.optional(),
    task_id: UuidSchema.optional(),
    failure: StoredFailureSchema.optional()
  })
  .strict();

const StoredActiveTurnSchema = z
  .object({
    client_message_id: UuidSchema,
    content: z.string(),
    task_id: UuidSchema,
    director_message_id: UuidSchema,
    attempt_no: z.number().int().min(1).max(DIRECTOR_SIDE_MAX_ATTEMPTS),
    owner_token: UuidSchema,
    expected_revision: z.number().int().nonnegative().max(DIRECTOR_SIDE_MAX_PAIRS),
    started_at: IsoDateSchema
  })
  .strict();

const StoredMetaSchema = z
  .object({
    v: z.literal(1),
    tenant_id: UuidSchema,
    owner_user_id: UuidSchema,
    project_id: UuidSchema,
    conversation_id: UuidSchema,
    side_thread_id: UuidSchema,
    anchor_message_id: UuidSchema,
    anchor_sequence: z.number().int().positive(),
    anchor_snapshot_hash: HashSchema,
    created_at: IsoDateSchema,
    hard_expires_at: IsoDateSchema,
    hard_expires_at_epoch_ms: z.number().int().positive(),
    status: z.enum(["open", "closed"])
  })
  .strict();

const StoredStateSchema = z
  .object({
    v: z.literal(1),
    revision: z.number().int().nonnegative().max(DIRECTOR_SIDE_MAX_PAIRS),
    messages: z.array(StoredSideMessageSchema).max(DIRECTOR_SIDE_MAX_PAIRS * 2),
    operations: z.array(StoredOperationSchema).max(DIRECTOR_SIDE_MAX_LOGICAL_MESSAGES),
    active_turn: StoredActiveTurnSchema.nullable(),
    last_activity_at: IsoDateSchema,
    expires_at: IsoDateSchema
  })
  .strict();

type StoredMeta = z.infer<typeof StoredMetaSchema>;
type StoredState = z.infer<typeof StoredStateSchema>;
type StoredOperation = z.infer<typeof StoredOperationSchema>;

export interface DirectorSideFailureSnapshot {
  readonly errorCode: ErrorCode;
  readonly params: ErrorParams;
  readonly safetySource?: "chat_input" | "inspiration";
  readonly blockedTermsTruncated?: boolean;
  readonly blockedTerms?: readonly ContentSafetyBlockedTerm[];
}

export interface DirectorSideMessageRecord {
  readonly id: ConversationMessageId;
  readonly sequence: number;
  readonly role: "user" | "director";
  readonly content: string;
  readonly clientMessageId: ConversationMessageId | null;
  readonly taskId: UUIDv7;
  readonly replyToMessageId: ConversationMessageId | null;
  readonly createdAt: Date;
}

export interface DirectorSideActiveTurn {
  readonly clientMessageId: ConversationMessageId;
  readonly content: string;
  readonly taskId: UUIDv7;
  readonly directorMessageId: ConversationMessageId;
  readonly attemptNo: number;
  readonly ownerToken: UUIDv7;
  readonly expectedRevision: number;
  readonly startedAt: Date;
}

export interface DirectorSideThreadSnapshot {
  readonly id: UUIDv7;
  readonly tenantId: TenantId;
  readonly ownerUserId: UserId;
  readonly projectId: ProjectId;
  readonly conversationId: ConversationId;
  readonly anchorMessageId: ConversationMessageId;
  readonly anchorSequence: number;
  readonly anchorSnapshotHash: string;
  readonly revision: number;
  readonly status: "open";
  readonly messages: readonly DirectorSideMessageRecord[];
  readonly activeTurn: DirectorSideActiveTurn | null;
  readonly createdAt: Date;
  readonly hardExpiresAt: Date;
  readonly lastActivityAt: Date;
  readonly expiresAt: Date;
}

export type DirectorSideCreateStoreResult =
  | { readonly kind: "created" | "replayed"; readonly thread: DirectorSideThreadSnapshot }
  | { readonly kind: "not_found" | "already_open" | "id_conflict" | "creation_blocked" };

export type DirectorSideGetStoreResult =
  | { readonly kind: "found"; readonly thread: DirectorSideThreadSnapshot }
  | {
      readonly kind: "orphaned";
      readonly thread: DirectorSideThreadSnapshot;
      readonly activeTurn: DirectorSideActiveTurn;
    }
  | { readonly kind: "not_found" };

export type DirectorSideInspectStoreResult =
  | { readonly kind: "not_found" }
  | { readonly kind: "new" | "retryable"; readonly thread: DirectorSideThreadSnapshot }
  | { readonly kind: "in_progress" }
  | {
      readonly kind: "orphaned";
      readonly thread: DirectorSideThreadSnapshot;
      readonly activeTurn: DirectorSideActiveTurn;
    }
  | {
      readonly kind: "succeeded";
      readonly thread: DirectorSideThreadSnapshot;
      readonly userMessage: DirectorSideMessageRecord;
      readonly assistantMessage: DirectorSideMessageRecord;
    }
  | {
      readonly kind: "failed_final";
      readonly thread: DirectorSideThreadSnapshot;
      readonly failure: DirectorSideFailureSnapshot;
    }
  | { readonly kind: "message_id_conflict" };

export type DirectorSideBeginStoreResult =
  | {
      readonly kind: "started";
      readonly thread: DirectorSideThreadSnapshot;
      readonly lease: DirectorSideTurnLease;
    }
  | {
      readonly kind:
        | "not_found"
        | "turn_in_progress"
        | "message_id_conflict"
        | "limit_reached"
        | "idempotency_in_progress"
        | "already_succeeded"
        | "already_failed_final";
    };

export type DirectorSidePublishStoreResult =
  | {
      readonly kind: "published";
      readonly thread: DirectorSideThreadSnapshot;
      readonly userMessage: DirectorSideMessageRecord;
      readonly assistantMessage: DirectorSideMessageRecord;
    }
  | { readonly kind: "fence_miss" | "not_found" };

export type DirectorSideReconcilePublicationStoreResult =
  | Extract<DirectorSidePublishStoreResult, { readonly kind: "published" }>
  | { readonly kind: "not_published" | "not_found" };

export interface DirectorSideThreadStore {
  create(input: Readonly<DirectorSideCreateStoreInput>): Promise<DirectorSideCreateStoreResult>;
  get(input: Readonly<DirectorSideIdentityInput>): Promise<DirectorSideGetStoreResult>;
  inspectOperation(
    input: Readonly<DirectorSideOperationIdentityInput>
  ): Promise<DirectorSideInspectStoreResult>;
  freezeBlocked(input: Readonly<DirectorSideFreezeBlockedInput>): Promise<
    | { readonly kind: "frozen" }
    | {
        readonly kind:
          "not_found" | "turn_in_progress" | "message_id_conflict" | "limit_reached" | "operation_exists";
      }
  >;
  beginAttempt(input: Readonly<DirectorSideBeginAttemptInput>): Promise<DirectorSideBeginStoreResult>;
  /** 只读核对同 task 的完整 pair；不要求仍持 lease，也不刷新 idle TTL。 */
  reconcilePublication(
    input: Readonly<DirectorSidePublicationInput>
  ): Promise<DirectorSideReconcilePublicationStoreResult>;
  /** owner/revision CAS 首次发布；完全相同的已提交 pair 以只读成功重放。 */
  publish(input: Readonly<DirectorSidePublishInput>): Promise<DirectorSidePublishStoreResult>;
  settleAttempt(
    input: Readonly<DirectorSideSettleAttemptInput>
  ): Promise<{ readonly kind: "settled" | "fence_miss" | "not_found" }>;
  abandonAttempt(
    input: Readonly<DirectorSideAbandonAttemptInput>
  ): Promise<{ readonly kind: "abandoned" | "fence_miss" | "not_found" }>;
  closeThread(input: Readonly<DirectorSideCloseInput>): Promise<{ readonly closedOwnedThread: boolean }>;
}

export interface DirectorSideIdentityInput {
  readonly tenantId: TenantId;
  readonly ownerUserId: UserId;
  readonly projectId: ProjectId;
  readonly conversationId: ConversationId;
  readonly sideThreadId: UUIDv7;
}

export interface DirectorSideCreateStoreInput extends DirectorSideIdentityInput {
  readonly anchorMessageId: ConversationMessageId;
  readonly anchorSequence: number;
  readonly anchorSnapshotHash: string;
  /** 为 false 时 Lua 只允许恢复同一已存在资源，禁止新建。 */
  readonly allowCreate: boolean;
  readonly now: Date;
}

export interface DirectorSideOperationIdentityInput extends DirectorSideIdentityInput {
  readonly clientMessageId: ConversationMessageId;
  readonly requestHash: string;
}

export interface DirectorSideFreezeBlockedInput extends DirectorSideOperationIdentityInput {
  readonly failure: DirectorSideFailureSnapshot;
  readonly now: Date;
  readonly hardExpiresAt: Date;
}

export interface DirectorSideBeginAttemptInput extends DirectorSideOperationIdentityInput {
  readonly content: string;
  readonly taskId: UUIDv7;
  readonly directorMessageId: ConversationMessageId;
  readonly ownerToken: UUIDv7;
  readonly expectedRevision: number;
  readonly now: Date;
  readonly hardExpiresAt: Date;
}

export interface DirectorSidePublicationInput extends DirectorSideIdentityInput {
  readonly lease: DirectorSideTurnLease;
  readonly userMessage: DirectorSideMessageRecord;
  readonly assistantMessage: DirectorSideMessageRecord;
}

export interface DirectorSidePublishInput extends DirectorSidePublicationInput {
  readonly now: Date;
}

export interface DirectorSideSettleAttemptInput extends DirectorSideIdentityInput {
  readonly lease: DirectorSideTurnLease;
  readonly final: boolean;
  readonly failure: DirectorSideFailureSnapshot;
}

export interface DirectorSideAbandonAttemptInput extends DirectorSideIdentityInput {
  readonly activeTurn: DirectorSideActiveTurn;
  readonly expiresAt: Date;
}

export interface DirectorSideCloseInput extends DirectorSideIdentityInput {
  readonly now: Date;
}

export interface DirectorSideThreadStoreDeps {
  readonly client: ValkeyClient;
}

export class DirectorSideStoreUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DirectorSideStoreUnavailableError";
  }
}

export class DirectorSideStoreContractError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DirectorSideStoreContractError";
  }
}

function sideKeys(input: Readonly<DirectorSideIdentityInput>): readonly [string, string, string, string] {
  for (const [field, value] of Object.entries({
    tenant_id: input.tenantId,
    owner_user_id: input.ownerUserId,
    project_id: input.projectId,
    conversation_id: input.conversationId,
    side_thread_id: input.sideThreadId
  })) {
    if (!UuidSchema.safeParse(value).success) {
      throw new DirectorSideStoreContractError(`${field} 必须是 UUID`);
    }
  }
  return [
    `nm:v1:director-side:meta:${input.tenantId}:${input.sideThreadId}`,
    `nm:v1:director-side:state:${input.tenantId}:${input.sideThreadId}`,
    `nm:v1:director-side:open:${input.tenantId}:${input.conversationId}`,
    `nm:v1:lease:director-side:${input.tenantId}:${input.sideThreadId}`
  ];
}

function refreshWindow(
  now: Date,
  hardExpiresAt: Date
): {
  readonly nowIso: string;
  readonly expiresAt: Date;
  readonly expiresAtMs: number;
} | null {
  const nowMs = now.getTime();
  const hardMs = hardExpiresAt.getTime();
  if (!Number.isFinite(nowMs) || !Number.isFinite(hardMs)) {
    throw new DirectorSideStoreContractError("旁路线程时间参数无效");
  }
  if (hardMs <= nowMs) return null;
  const expiresAtMs = Math.min(nowMs + DIRECTOR_SIDE_IDLE_TTL_MS, hardMs);
  return { nowIso: now.toISOString(), expiresAt: new Date(expiresAtMs), expiresAtMs };
}

function storedFailure(failure: Readonly<DirectorSideFailureSnapshot>): z.infer<typeof StoredFailureSchema> {
  return StoredFailureSchema.parse({
    error_code: failure.errorCode,
    params: failure.params,
    ...(failure.safetySource === undefined ? {} : { safety_source: failure.safetySource }),
    ...(failure.blockedTermsTruncated === undefined
      ? {}
      : { blocked_terms_truncated: failure.blockedTermsTruncated }),
    ...(failure.blockedTerms === undefined ? {} : { blocked_terms: failure.blockedTerms })
  });
}

function failureSnapshot(failure: z.infer<typeof StoredFailureSchema>): DirectorSideFailureSnapshot {
  return {
    errorCode: failure.error_code,
    params: failure.params,
    ...(failure.safety_source === undefined ? {} : { safetySource: failure.safety_source }),
    ...(failure.blocked_terms_truncated === undefined
      ? {}
      : { blockedTermsTruncated: failure.blocked_terms_truncated }),
    ...(failure.blocked_terms === undefined ? {} : { blockedTerms: failure.blocked_terms })
  };
}

function toMessage(message: z.infer<typeof StoredSideMessageSchema>): DirectorSideMessageRecord {
  return {
    id: message.id,
    sequence: message.sequence,
    role: message.role,
    content: message.content,
    clientMessageId: message.client_message_id,
    taskId: message.task_id,
    replyToMessageId: message.reply_to_message_id,
    createdAt: new Date(message.created_at)
  };
}

function toStoredMessage(
  message: Readonly<DirectorSideMessageRecord>
): z.infer<typeof StoredSideMessageSchema> {
  return StoredSideMessageSchema.parse({
    id: message.id,
    sequence: message.sequence,
    role: message.role,
    content: message.content,
    client_message_id: message.clientMessageId,
    task_id: message.taskId,
    reply_to_message_id: message.replyToMessageId,
    created_at: message.createdAt.toISOString()
  });
}

function toActiveTurn(active: z.infer<typeof StoredActiveTurnSchema>): DirectorSideActiveTurn {
  return {
    clientMessageId: active.client_message_id,
    content: active.content,
    taskId: active.task_id,
    directorMessageId: active.director_message_id,
    attemptNo: active.attempt_no,
    ownerToken: active.owner_token,
    expectedRevision: active.expected_revision,
    startedAt: new Date(active.started_at)
  };
}

function validateStateInvariants(meta: StoredMeta, state: StoredState): void {
  if (state.messages.length !== state.revision * 2) {
    throw new DirectorSideStoreContractError("旁路 state messages 数量与 revision 不一致");
  }
  for (let index = 0; index < state.messages.length; index += 2) {
    const user = state.messages[index];
    const assistant = state.messages[index + 1];
    if (
      user?.role !== "user" ||
      user.sequence !== index + 1 ||
      user.client_message_id !== user.id ||
      user.reply_to_message_id !== null ||
      assistant?.role !== "director" ||
      assistant.sequence !== index + 2 ||
      assistant.client_message_id !== null ||
      assistant.task_id !== user.task_id ||
      assistant.reply_to_message_id !== user.id
    ) {
      throw new DirectorSideStoreContractError("旁路 state 含不成对或不连续的消息");
    }
  }
  if (meta.status !== "open") {
    throw new DirectorSideStoreContractError("open state 绑定到非 open meta");
  }
}

function toSnapshot(metaValue: unknown, stateValue: unknown): DirectorSideThreadSnapshot {
  const parsedMeta = StoredMetaSchema.safeParse(metaValue);
  const parsedState = StoredStateSchema.safeParse(stateValue);
  if (!parsedMeta.success || !parsedState.success) {
    throw new DirectorSideStoreContractError(
      "Valkey Director side meta/state 不符合 schema",
      !parsedMeta.success ? parsedMeta.error : parsedState.error
    );
  }
  const meta = parsedMeta.data;
  const state = parsedState.data;
  validateStateInvariants(meta, state);
  return {
    id: meta.side_thread_id,
    tenantId: meta.tenant_id,
    ownerUserId: meta.owner_user_id,
    projectId: meta.project_id,
    conversationId: meta.conversation_id,
    anchorMessageId: meta.anchor_message_id,
    anchorSequence: meta.anchor_sequence,
    anchorSnapshotHash: meta.anchor_snapshot_hash,
    revision: state.revision,
    status: "open",
    messages: state.messages.map(toMessage),
    activeTurn: state.active_turn === null ? null : toActiveTurn(state.active_turn),
    createdAt: new Date(meta.created_at),
    hardExpiresAt: new Date(meta.hard_expires_at),
    lastActivityAt: new Date(state.last_activity_at),
    expiresAt: new Date(state.expires_at)
  };
}

function parseJson(text: string, field: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new DirectorSideStoreContractError(`${field} 不是合法 JSON`, cause);
  }
}

function replyParts(reply: unknown): readonly string[] {
  if (!Array.isArray(reply) || reply.length < 1 || !reply.every((part) => typeof part === "string")) {
    throw new DirectorSideStoreContractError("Director side Lua 返回值必须是字符串数组");
  }
  return reply;
}

function replyCode(parts: readonly string[]): string {
  const code = parts[0];
  if (code === undefined) throw new DirectorSideStoreContractError("Director side Lua 返回空数组");
  return code;
}

function replySnapshot(parts: readonly string[]): DirectorSideThreadSnapshot {
  const meta = parts[1];
  const state = parts[2];
  if (meta === undefined || state === undefined) {
    throw new DirectorSideStoreContractError("Director side Lua 成功返回缺少 meta/state");
  }
  return toSnapshot(parseJson(meta, "meta"), parseJson(state, "state"));
}

const CREATE_SCRIPT = `
local meta_raw = redis.call("GET", KEYS[1])
if meta_raw then
  local meta = cjson.decode(meta_raw)
  if meta.owner_user_id ~= ARGV[1] then return {"NOT_FOUND"} end
  if meta.project_id ~= ARGV[2] or meta.conversation_id ~= ARGV[3]
    or meta.anchor_message_id ~= ARGV[4] or tostring(meta.anchor_sequence) ~= ARGV[5]
    or meta.anchor_snapshot_hash ~= ARGV[6] then return {"ID_CONFLICT"} end
  local state_raw = redis.call("GET", KEYS[2])
  if meta.status ~= "open" or not state_raw then return {"NOT_FOUND"} end
  return {"REPLAY", meta_raw, state_raw}
end

if ARGV[12] ~= "1" then return {"CREATION_BLOCKED"} end

local open_raw = redis.call("GET", KEYS[3])
if open_raw then
  local pointer = cjson.decode(open_raw)
  if pointer.state_key and redis.call("EXISTS", pointer.state_key) == 1 then
    return {"ALREADY_OPEN"}
  end
  redis.call("DEL", KEYS[3])
end

redis.call("SET", KEYS[1], ARGV[7])
redis.call("PEXPIREAT", KEYS[1], ARGV[8])
redis.call("SET", KEYS[2], ARGV[9])
redis.call("PEXPIREAT", KEYS[2], ARGV[10])
redis.call("SET", KEYS[3], ARGV[11])
redis.call("PEXPIREAT", KEYS[3], ARGV[10])
return {"CREATED", ARGV[7], ARGV[9]}
`.trim();

const GET_SCRIPT = `
local meta_raw = redis.call("GET", KEYS[1])
local state_raw = redis.call("GET", KEYS[2])
if not meta_raw or not state_raw then return {"NOT_FOUND"} end
local meta = cjson.decode(meta_raw)
if meta.status ~= "open" or meta.owner_user_id ~= ARGV[1]
  or meta.project_id ~= ARGV[2] or meta.conversation_id ~= ARGV[3] then
  return {"NOT_FOUND"}
end
local lease_owner = redis.call("GET", KEYS[4]) or ""
return {"OK", meta_raw, state_raw, lease_owner}
`.trim();

const INSPECT_SCRIPT = `
local meta_raw = redis.call("GET", KEYS[1])
local state_raw = redis.call("GET", KEYS[2])
if not meta_raw or not state_raw then return {"NOT_FOUND"} end
local meta = cjson.decode(meta_raw)
if meta.status ~= "open" or meta.owner_user_id ~= ARGV[1]
  or meta.project_id ~= ARGV[2] or meta.conversation_id ~= ARGV[3] then
  return {"NOT_FOUND"}
end
local lease_owner = redis.call("GET", KEYS[4]) or ""
return {"OK", meta_raw, state_raw, lease_owner}
`.trim();

// Valkey 自带 lua-cjson 会把空 Lua table 编码成 `{}`。state 的两个数组必须保持 JSON array，
// 因此只对固定字段手工拼接外层对象，所有动态字符串仍逐项交给 cjson.encode 转义。
const ENCODE_STATE_LUA = `
local function encode_state(value)
  local messages = #value.messages == 0 and "[]" or cjson.encode(value.messages)
  local operations = #value.operations == 0 and "[]" or cjson.encode(value.operations)
  local active = value.active_turn == cjson.null and "null" or cjson.encode(value.active_turn)
  return "{\\\"v\\\":" .. tostring(value.v)
    .. ",\\\"revision\\\":" .. tostring(value.revision)
    .. ",\\\"messages\\\":" .. messages
    .. ",\\\"operations\\\":" .. operations
    .. ",\\\"active_turn\\\":" .. active
    .. ",\\\"last_activity_at\\\":" .. cjson.encode(value.last_activity_at)
    .. ",\\\"expires_at\\\":" .. cjson.encode(value.expires_at) .. "}"
end
`.trim();

const MESSAGE_ID_EXISTS_LUA = `
local function message_id_exists(messages, message_id)
  for _, message in ipairs(messages) do
    if message.id == message_id then return true end
  end
  return false
end
`.trim();

const FREEZE_BLOCKED_SCRIPT = `${ENCODE_STATE_LUA}
${MESSAGE_ID_EXISTS_LUA}
local meta_raw = redis.call("GET", KEYS[1])
local state_raw = redis.call("GET", KEYS[2])
if not meta_raw or not state_raw then return {"NOT_FOUND"} end
local meta = cjson.decode(meta_raw)
local state = cjson.decode(state_raw)
if meta.status ~= "open" or meta.owner_user_id ~= ARGV[1]
  or meta.project_id ~= ARGV[2] or meta.conversation_id ~= ARGV[3] then return {"NOT_FOUND"} end
for _, operation in ipairs(state.operations) do
  if operation.client_message_id == ARGV[4] then
    if operation.request_hash ~= ARGV[5] then return {"MESSAGE_ID_CONFLICT"} end
    return {"OPERATION_EXISTS"}
  end
end
if message_id_exists(state.messages, ARGV[4]) then return {"MESSAGE_ID_CONFLICT"} end
if state.active_turn ~= cjson.null then return {"TURN_IN_PROGRESS"} end
if #state.operations >= ${String(DIRECTOR_SIDE_MAX_LOGICAL_MESSAGES)}
  or state.revision >= ${String(DIRECTOR_SIDE_MAX_PAIRS)} then return {"LIMIT_REACHED"} end
table.insert(state.operations, {
  client_message_id = ARGV[4], request_hash = ARGV[5], attempt_count = 0,
  status = "failed_final", failure = cjson.decode(ARGV[6])
})
local encoded = encode_state(state)
redis.call("SET", KEYS[2], encoded, "KEEPTTL")
return {"FROZEN"}
`.trim();

const BEGIN_ATTEMPT_SCRIPT = `${ENCODE_STATE_LUA}
${MESSAGE_ID_EXISTS_LUA}
local meta_raw = redis.call("GET", KEYS[1])
local state_raw = redis.call("GET", KEYS[2])
if not meta_raw or not state_raw then return {"NOT_FOUND"} end
local meta = cjson.decode(meta_raw)
local state = cjson.decode(state_raw)
if meta.status ~= "open" or meta.owner_user_id ~= ARGV[1]
  or meta.project_id ~= ARGV[2] or meta.conversation_id ~= ARGV[3] then return {"NOT_FOUND"} end
local found = nil
for _, operation in ipairs(state.operations) do
  if operation.client_message_id == ARGV[4] then found = operation break end
end
if found then
  if found.request_hash ~= ARGV[5] then return {"MESSAGE_ID_CONFLICT"} end
  if found.status == "processing" then return {"IDEMPOTENCY_IN_PROGRESS"} end
  if found.status == "succeeded" then return {"ALREADY_SUCCEEDED"} end
  if found.status == "failed_final" then return {"ALREADY_FAILED_FINAL"} end
end
if not found and message_id_exists(state.messages, ARGV[4]) then
  return {"MESSAGE_ID_CONFLICT"}
end
if tostring(state.revision) ~= ARGV[10] then return {"TURN_IN_PROGRESS"} end
if found then
  if found.attempt_count >= ${String(DIRECTOR_SIDE_MAX_ATTEMPTS)} then return {"LIMIT_REACHED"} end
else
  if #state.operations >= ${String(DIRECTOR_SIDE_MAX_LOGICAL_MESSAGES)} then return {"LIMIT_REACHED"} end
  found = { client_message_id = ARGV[4], request_hash = ARGV[5], attempt_count = 0 }
  table.insert(state.operations, found)
end
if state.active_turn ~= cjson.null or state.revision >= ${String(DIRECTOR_SIDE_MAX_PAIRS)} then
  return {state.revision >= ${String(DIRECTOR_SIDE_MAX_PAIRS)} and "LIMIT_REACHED" or "TURN_IN_PROGRESS"}
end
if redis.call("EXISTS", KEYS[4]) == 1 then return {"TURN_IN_PROGRESS"} end
found.attempt_count = found.attempt_count + 1
found.status = "processing"
found.task_id = ARGV[6]
found.director_message_id = ARGV[7]
found.failure = nil
state.active_turn = {
  client_message_id = ARGV[4], content = ARGV[8], task_id = ARGV[6],
  director_message_id = ARGV[7], attempt_no = found.attempt_count,
  owner_token = ARGV[9], expected_revision = state.revision, started_at = ARGV[11]
}
state.last_activity_at = ARGV[11]
state.expires_at = ARGV[12]
local encoded = encode_state(state)
redis.call("SET", KEYS[2], encoded)
redis.call("PEXPIREAT", KEYS[2], ARGV[13])
redis.call("PEXPIREAT", KEYS[3], ARGV[13])
redis.call("SET", KEYS[4], ARGV[9], "PX", ARGV[14])
return {"STARTED", meta_raw, encoded}
`.trim();

const PUBLISH_SCRIPT = `${ENCODE_STATE_LUA}
local function same_nullable(left, right)
  if left == cjson.null then return right == cjson.null end
  if right == cjson.null then return false end
  return left == right
end
local function same_message(left, right)
  return left.id == right.id
    and tostring(left.sequence) == tostring(right.sequence)
    and left.role == right.role
    and left.content == right.content
    and same_nullable(left.client_message_id, right.client_message_id)
    and left.task_id == right.task_id
    and same_nullable(left.reply_to_message_id, right.reply_to_message_id)
    and left.created_at == right.created_at
end
local meta_raw = redis.call("GET", KEYS[1])
local state_raw = redis.call("GET", KEYS[2])
if not meta_raw or not state_raw then return {"NOT_FOUND"} end
local meta = cjson.decode(meta_raw)
local state = cjson.decode(state_raw)
if meta.status ~= "open" or meta.owner_user_id ~= ARGV[1]
  or meta.project_id ~= ARGV[2] or meta.conversation_id ~= ARGV[3] then return {"NOT_FOUND"} end
local user_message = cjson.decode(ARGV[7])
local assistant_message = cjson.decode(ARGV[8])
local operation = nil
for _, candidate in ipairs(state.operations) do
  if candidate.task_id == ARGV[5] then operation = candidate break end
end
if operation and operation.status == "succeeded" then
  local replay_user_sequence = tonumber(ARGV[6]) * 2 + 1
  if tonumber(user_message.sequence) ~= replay_user_sequence
    or tonumber(assistant_message.sequence) ~= replay_user_sequence + 1
    or operation.user_message_id ~= user_message.id
    or operation.director_message_id ~= assistant_message.id then return {"PUBLICATION_MISMATCH"} end
  local stored_user = nil
  local stored_assistant = nil
  for _, message in ipairs(state.messages) do
    if message.id == operation.user_message_id then stored_user = message end
    if message.id == operation.director_message_id then stored_assistant = message end
  end
  if not stored_user or not stored_assistant
    or not same_message(stored_user, user_message)
    or not same_message(stored_assistant, assistant_message) then return {"PUBLICATION_MISMATCH"} end
  return {"REPLAYED", meta_raw, state_raw}
end
if ARGV[12] == "RECONCILE" then return {"NOT_PUBLISHED"} end
if ARGV[12] ~= "COMMIT" then return {"INVALID_MODE"} end
local active = state.active_turn
if active == cjson.null or active.owner_token ~= ARGV[4] or active.task_id ~= ARGV[5]
  or tostring(active.expected_revision) ~= ARGV[6] or tostring(state.revision) ~= ARGV[6]
  or redis.call("GET", KEYS[4]) ~= ARGV[4] then return {"FENCE_MISS"} end
if user_message.id ~= active.client_message_id
  or not operation or operation.status ~= "processing" or operation.task_id ~= ARGV[5] then
  return {"FENCE_MISS"}
end
local expected_user_sequence = state.revision * 2 + 1
if user_message.id ~= active.client_message_id
  or user_message.client_message_id ~= active.client_message_id
  or user_message.role ~= "user" or user_message.content ~= active.content
  or user_message.task_id ~= active.task_id or user_message.reply_to_message_id ~= cjson.null
  or tonumber(user_message.sequence) ~= expected_user_sequence
  or assistant_message.id ~= active.director_message_id
  or assistant_message.client_message_id ~= cjson.null or assistant_message.role ~= "director"
  or assistant_message.task_id ~= active.task_id
  or assistant_message.reply_to_message_id ~= active.client_message_id
  or tonumber(assistant_message.sequence) ~= expected_user_sequence + 1 then
  return {"FENCE_MISS"}
end
table.insert(state.messages, user_message)
table.insert(state.messages, assistant_message)
state.revision = state.revision + 1
operation.status = "succeeded"
operation.user_message_id = user_message.id
operation.director_message_id = assistant_message.id
operation.task_id = ARGV[5]
operation.failure = nil
state.active_turn = cjson.null
state.last_activity_at = ARGV[9]
state.expires_at = ARGV[10]
local encoded = encode_state(state)
redis.call("SET", KEYS[2], encoded)
redis.call("PEXPIREAT", KEYS[2], ARGV[11])
redis.call("PEXPIREAT", KEYS[3], ARGV[11])
redis.call("DEL", KEYS[4])
return {"PUBLISHED", meta_raw, encoded}
`.trim();

const SETTLE_SCRIPT = `${ENCODE_STATE_LUA}
local meta_raw = redis.call("GET", KEYS[1])
local state_raw = redis.call("GET", KEYS[2])
if not meta_raw or not state_raw then return {"NOT_FOUND"} end
local meta = cjson.decode(meta_raw)
local state = cjson.decode(state_raw)
if meta.status ~= "open" or meta.owner_user_id ~= ARGV[1]
  or meta.project_id ~= ARGV[2] or meta.conversation_id ~= ARGV[3] then return {"NOT_FOUND"} end
local active = state.active_turn
if active == cjson.null or active.owner_token ~= ARGV[4] or active.task_id ~= ARGV[5]
  or tostring(active.expected_revision) ~= ARGV[6] or tostring(state.revision) ~= ARGV[6]
  or redis.call("GET", KEYS[4]) ~= ARGV[4] then return {"FENCE_MISS"} end
local found = false
for _, operation in ipairs(state.operations) do
  if operation.client_message_id == active.client_message_id then
    if operation.status ~= "processing" or operation.task_id ~= ARGV[5] then return {"FENCE_MISS"} end
    found = true
    operation.status = ARGV[7]
    operation.failure = cjson.decode(ARGV[8])
    break
  end
end
if not found then return {"FENCE_MISS"} end
state.active_turn = cjson.null
local encoded = encode_state(state)
redis.call("SET", KEYS[2], encoded)
redis.call("PEXPIREAT", KEYS[2], ARGV[9])
redis.call("DEL", KEYS[4])
return {"SETTLED"}
`.trim();

const ABANDON_SCRIPT = `${ENCODE_STATE_LUA}
local meta_raw = redis.call("GET", KEYS[1])
local state_raw = redis.call("GET", KEYS[2])
if not meta_raw or not state_raw then return {"NOT_FOUND"} end
local meta = cjson.decode(meta_raw)
local state = cjson.decode(state_raw)
if meta.status ~= "open" or meta.owner_user_id ~= ARGV[1]
  or meta.project_id ~= ARGV[2] or meta.conversation_id ~= ARGV[3] then return {"NOT_FOUND"} end
local active = state.active_turn
if active == cjson.null or active.owner_token ~= ARGV[4] or active.task_id ~= ARGV[5]
  or tostring(active.expected_revision) ~= tostring(state.revision)
  or redis.call("EXISTS", KEYS[4]) == 1 then return {"FENCE_MISS"} end
local found = false
for _, operation in ipairs(state.operations) do
  if operation.client_message_id == active.client_message_id then
    if operation.status ~= "processing" or operation.task_id ~= ARGV[5] then return {"FENCE_MISS"} end
    found = true
    operation.status = "failed_retryable"
    operation.failure = nil
    break
  end
end
if not found then return {"FENCE_MISS"} end
state.active_turn = cjson.null
local encoded = encode_state(state)
redis.call("SET", KEYS[2], encoded)
redis.call("PEXPIREAT", KEYS[2], ARGV[6])
return {"ABANDONED"}
`.trim();

const CLOSE_SCRIPT = `
local meta_raw = redis.call("GET", KEYS[1])
if not meta_raw then return {"CLOSED_OTHER"} end
local meta = cjson.decode(meta_raw)
if meta.owner_user_id ~= ARGV[1] or meta.project_id ~= ARGV[2]
  or meta.conversation_id ~= ARGV[3] then return {"CLOSED_OTHER"} end
redis.call("DEL", KEYS[2])
local open_raw = redis.call("GET", KEYS[3])
if open_raw then
  local pointer = cjson.decode(open_raw)
  if pointer.side_thread_id == meta.side_thread_id then redis.call("DEL", KEYS[3]) end
end
redis.call("DEL", KEYS[4])
meta.status = "closed"
local remaining = tonumber(meta.hard_expires_at_epoch_ms) - tonumber(ARGV[4])
if remaining > 0 then
  redis.call("SET", KEYS[1], cjson.encode(meta), "PX", remaining)
else
  redis.call("DEL", KEYS[1])
end
return {"CLOSED_OWNED"}
`.trim();

function operationFor(
  state: StoredState,
  clientMessageId: ConversationMessageId
): StoredOperation | undefined {
  return state.operations.find((operation) => operation.client_message_id === clientMessageId);
}

function messagesForSuccess(
  thread: DirectorSideThreadSnapshot,
  operation: StoredOperation
): readonly [DirectorSideMessageRecord, DirectorSideMessageRecord] {
  const user = thread.messages.find((message) => message.id === operation.user_message_id);
  const assistant = thread.messages.find((message) => message.id === operation.director_message_id);
  if (
    user?.role !== "user" ||
    assistant?.role !== "director" ||
    user.taskId !== operation.task_id ||
    assistant.taskId !== operation.task_id ||
    assistant.replyToMessageId !== user.id
  ) {
    throw new DirectorSideStoreContractError("旁路 succeeded operation 无法恢复精确消息对");
  }
  return [user, assistant];
}

function samePublicationMessage(
  left: Readonly<DirectorSideMessageRecord>,
  right: Readonly<DirectorSideMessageRecord>
): boolean {
  return JSON.stringify(toStoredMessage(left)) === JSON.stringify(toStoredMessage(right));
}

function publicationResult(
  parts: readonly string[],
  input: Readonly<DirectorSidePublicationInput>
): Extract<DirectorSidePublishStoreResult, { readonly kind: "published" }> {
  const thread = replySnapshot(parts);
  const parsedState = StoredStateSchema.parse(parseJson(parts[2] ?? "", "state"));
  const operation = operationFor(parsedState, input.userMessage.id);
  if (operation?.status !== "succeeded" || operation.task_id !== input.lease.taskId) {
    throw new DirectorSideStoreContractError("publish 成功结果缺少当前 task 的 succeeded operation");
  }
  const [userMessage, assistantMessage] = messagesForSuccess(thread, operation);
  if (
    !samePublicationMessage(userMessage, input.userMessage) ||
    !samePublicationMessage(assistantMessage, input.assistantMessage)
  ) {
    throw new DirectorSideStoreContractError("publish 成功结果与提交 pair 不一致");
  }
  return { kind: "published", thread, userMessage, assistantMessage };
}

export function createDirectorSideThreadStore(
  deps: Readonly<DirectorSideThreadStoreDeps>
): DirectorSideThreadStore {
  const evaluate = async (
    script: string,
    keys: readonly string[],
    args: readonly string[]
  ): Promise<readonly string[]> => {
    if (!deps.client.isReady) {
      throw new DirectorSideStoreUnavailableError("Valkey 当前不可用");
    }
    try {
      return replyParts(await deps.client.eval(script, keys, args));
    } catch (cause) {
      if (cause instanceof DirectorSideStoreContractError) throw cause;
      throw new DirectorSideStoreUnavailableError("Director side Valkey EVAL 失败", cause);
    }
  };

  return {
    async create(input) {
      const keys = sideKeys(input);
      if (!UuidSchema.safeParse(input.anchorMessageId).success || input.anchorSequence < 1) {
        throw new DirectorSideStoreContractError("anchor identity 非法");
      }
      if (!HashSchema.safeParse(input.anchorSnapshotHash).success) {
        throw new DirectorSideStoreContractError("anchor_snapshot_hash 非法");
      }
      const hardExpiresAt = new Date(input.now.getTime() + DIRECTOR_SIDE_HARD_TTL_MS);
      const window = refreshWindow(input.now, hardExpiresAt);
      if (window === null) {
        throw new DirectorSideStoreContractError("新旁路线程 hard TTL 计算结果无效");
      }
      const meta = StoredMetaSchema.parse({
        v: 1,
        tenant_id: input.tenantId,
        owner_user_id: input.ownerUserId,
        project_id: input.projectId,
        conversation_id: input.conversationId,
        side_thread_id: input.sideThreadId,
        anchor_message_id: input.anchorMessageId,
        anchor_sequence: input.anchorSequence,
        anchor_snapshot_hash: input.anchorSnapshotHash,
        created_at: input.now.toISOString(),
        hard_expires_at: hardExpiresAt.toISOString(),
        hard_expires_at_epoch_ms: hardExpiresAt.getTime(),
        status: "open"
      });
      const state = StoredStateSchema.parse({
        v: 1,
        revision: 0,
        messages: [],
        operations: [],
        active_turn: null,
        last_activity_at: window.nowIso,
        expires_at: window.expiresAt.toISOString()
      });
      const pointer = JSON.stringify({
        side_thread_id: input.sideThreadId,
        owner_user_id: input.ownerUserId,
        state_key: keys[1]
      });
      const parts = await evaluate(CREATE_SCRIPT, keys, [
        input.ownerUserId,
        input.projectId,
        input.conversationId,
        input.anchorMessageId,
        String(input.anchorSequence),
        input.anchorSnapshotHash,
        JSON.stringify(meta),
        String(hardExpiresAt.getTime()),
        JSON.stringify(state),
        String(window.expiresAtMs),
        pointer,
        input.allowCreate ? "1" : "0"
      ]);
      switch (replyCode(parts)) {
        case "CREATED":
          return { kind: "created", thread: replySnapshot(parts) };
        case "REPLAY":
          return { kind: "replayed", thread: replySnapshot(parts) };
        case "NOT_FOUND":
          return { kind: "not_found" };
        case "ALREADY_OPEN":
          return { kind: "already_open" };
        case "ID_CONFLICT":
          return { kind: "id_conflict" };
        case "CREATION_BLOCKED":
          return { kind: "creation_blocked" };
        default:
          throw new DirectorSideStoreContractError(`create Lua 未知结果：${replyCode(parts)}`);
      }
    },

    async get(input) {
      const parts = await evaluate(GET_SCRIPT, sideKeys(input), [
        input.ownerUserId,
        input.projectId,
        input.conversationId
      ]);
      if (parts[0] === "NOT_FOUND") return { kind: "not_found" };
      if (parts[0] !== "OK") {
        throw new DirectorSideStoreContractError(`get Lua 未知结果：${String(parts[0])}`);
      }
      const thread = replySnapshot(parts);
      if (thread.activeTurn !== null) {
        const leaseOwner = parts[3] ?? "";
        if (leaseOwner === "") {
          return { kind: "orphaned", thread, activeTurn: thread.activeTurn };
        }
        if (leaseOwner !== thread.activeTurn.ownerToken) {
          throw new DirectorSideStoreContractError("active turn 与 lease owner 不一致");
        }
      }
      return { kind: "found", thread };
    },

    async inspectOperation(input) {
      if (!HashSchema.safeParse(input.requestHash).success) {
        throw new DirectorSideStoreContractError("request_hash 非法");
      }
      const parts = await evaluate(INSPECT_SCRIPT, sideKeys(input), [
        input.ownerUserId,
        input.projectId,
        input.conversationId
      ]);
      if (parts[0] === "NOT_FOUND") return { kind: "not_found" };
      if (parts[0] !== "OK") {
        throw new DirectorSideStoreContractError(`inspect Lua 未知结果：${String(parts[0])}`);
      }
      const thread = replySnapshot(parts);
      const parsedState = StoredStateSchema.parse(parseJson(parts[2] ?? "", "state"));
      const operation = operationFor(parsedState, input.clientMessageId);
      if (operation === undefined) {
        if (thread.messages.some((message) => message.id === input.clientMessageId)) {
          return { kind: "message_id_conflict" };
        }
        if (thread.activeTurn !== null && (parts[3] ?? "") === "") {
          return { kind: "orphaned", thread, activeTurn: thread.activeTurn };
        }
        return { kind: "new", thread };
      }
      if (operation.request_hash !== input.requestHash) return { kind: "message_id_conflict" };
      switch (operation.status) {
        case "processing": {
          const active = thread.activeTurn;
          if (active?.clientMessageId !== input.clientMessageId) {
            throw new DirectorSideStoreContractError("processing operation 缺少对应 active_turn");
          }
          return (parts[3] ?? "") === active.ownerToken
            ? { kind: "in_progress" }
            : { kind: "orphaned", thread, activeTurn: active };
        }
        case "succeeded": {
          const [userMessage, assistantMessage] = messagesForSuccess(thread, operation);
          return { kind: "succeeded", thread, userMessage, assistantMessage };
        }
        case "failed_final":
          if (operation.failure === undefined) {
            throw new DirectorSideStoreContractError("failed_final operation 缺少冻结错误");
          }
          return { kind: "failed_final", thread, failure: failureSnapshot(operation.failure) };
        case "failed_retryable":
          return { kind: "retryable", thread };
        default: {
          const exhaustive: never = operation.status;
          throw new DirectorSideStoreContractError(`未知 operation status：${String(exhaustive)}`);
        }
      }
    },

    async freezeBlocked(input) {
      const parts = await evaluate(FREEZE_BLOCKED_SCRIPT, sideKeys(input), [
        input.ownerUserId,
        input.projectId,
        input.conversationId,
        input.clientMessageId,
        input.requestHash,
        JSON.stringify(storedFailure(input.failure))
      ]);
      switch (replyCode(parts)) {
        case "FROZEN":
          return { kind: "frozen" };
        case "NOT_FOUND":
          return { kind: "not_found" };
        case "TURN_IN_PROGRESS":
          return { kind: "turn_in_progress" };
        case "MESSAGE_ID_CONFLICT":
          return { kind: "message_id_conflict" };
        case "LIMIT_REACHED":
          return { kind: "limit_reached" };
        case "OPERATION_EXISTS":
          return { kind: "operation_exists" };
        default:
          throw new DirectorSideStoreContractError(`freeze Lua 未知结果：${replyCode(parts)}`);
      }
    },

    async beginAttempt(input) {
      const window = refreshWindow(input.now, input.hardExpiresAt);
      if (window === null) return { kind: "not_found" };
      const keys = sideKeys(input);
      const connectionEpoch = deps.client.connectionEpoch;
      const parts = await evaluate(BEGIN_ATTEMPT_SCRIPT, keys, [
        input.ownerUserId,
        input.projectId,
        input.conversationId,
        input.clientMessageId,
        input.requestHash,
        input.taskId,
        input.directorMessageId,
        input.content,
        input.ownerToken,
        String(input.expectedRevision),
        window.nowIso,
        window.expiresAt.toISOString(),
        String(window.expiresAtMs),
        String(DIRECTOR_SIDE_TURN_LEASE_TTL_MS)
      ]);
      switch (replyCode(parts)) {
        case "STARTED": {
          const thread = replySnapshot(parts);
          const active = thread.activeTurn;
          if (
            active?.taskId !== input.taskId ||
            active.ownerToken !== input.ownerToken ||
            active.expectedRevision !== input.expectedRevision
          ) {
            throw new DirectorSideStoreContractError("begin 返回的 active turn 与 claim 不一致");
          }
          return {
            kind: "started",
            thread,
            lease: {
              tenantId: input.tenantId,
              sideThreadId: input.sideThreadId,
              projectId: input.projectId,
              conversationId: input.conversationId,
              taskId: input.taskId,
              ownerToken: input.ownerToken,
              expectedRevision: input.expectedRevision,
              hardExpiresAt: input.hardExpiresAt,
              stateExpiresAt: window.expiresAt,
              metaKey: keys[0],
              stateKey: keys[1],
              leaseKey: keys[3],
              connectionEpoch
            }
          };
        }
        case "NOT_FOUND":
          return { kind: "not_found" };
        case "TURN_IN_PROGRESS":
          return { kind: "turn_in_progress" };
        case "MESSAGE_ID_CONFLICT":
          return { kind: "message_id_conflict" };
        case "LIMIT_REACHED":
          return { kind: "limit_reached" };
        case "IDEMPOTENCY_IN_PROGRESS":
          return { kind: "idempotency_in_progress" };
        case "ALREADY_SUCCEEDED":
          return { kind: "already_succeeded" };
        case "ALREADY_FAILED_FINAL":
          return { kind: "already_failed_final" };
        default:
          throw new DirectorSideStoreContractError(`begin Lua 未知结果：${replyCode(parts)}`);
      }
    },

    async reconcilePublication(input) {
      const parts = await evaluate(PUBLISH_SCRIPT, sideKeys(input), [
        input.ownerUserId,
        input.projectId,
        input.conversationId,
        input.lease.ownerToken,
        input.lease.taskId,
        String(input.lease.expectedRevision),
        JSON.stringify(toStoredMessage(input.userMessage)),
        JSON.stringify(toStoredMessage(input.assistantMessage)),
        "",
        "",
        "",
        "RECONCILE"
      ]);
      switch (replyCode(parts)) {
        case "REPLAYED":
          return publicationResult(parts, input);
        case "NOT_PUBLISHED":
          return { kind: "not_published" };
        case "NOT_FOUND":
          return { kind: "not_found" };
        case "PUBLICATION_MISMATCH":
          throw new DirectorSideStoreContractError("publish 对账命中当前 task，但冻结 pair 不一致");
        default:
          throw new DirectorSideStoreContractError(`publish 对账 Lua 未知结果：${replyCode(parts)}`);
      }
    },

    async publish(input) {
      const window = refreshWindow(input.now, input.lease.hardExpiresAt);
      if (window === null) return { kind: "not_found" };
      const parts = await evaluate(PUBLISH_SCRIPT, sideKeys(input), [
        input.ownerUserId,
        input.projectId,
        input.conversationId,
        input.lease.ownerToken,
        input.lease.taskId,
        String(input.lease.expectedRevision),
        JSON.stringify(toStoredMessage(input.userMessage)),
        JSON.stringify(toStoredMessage(input.assistantMessage)),
        window.nowIso,
        window.expiresAt.toISOString(),
        String(window.expiresAtMs),
        "COMMIT"
      ]);
      if (parts[0] === "NOT_FOUND") return { kind: "not_found" };
      if (parts[0] === "FENCE_MISS") return { kind: "fence_miss" };
      if (parts[0] === "PUBLICATION_MISMATCH") {
        throw new DirectorSideStoreContractError("publish 重放命中当前 task，但冻结 pair 不一致");
      }
      if (parts[0] !== "PUBLISHED" && parts[0] !== "REPLAYED") {
        throw new DirectorSideStoreContractError(`publish Lua 未知结果：${String(parts[0])}`);
      }
      return publicationResult(parts, input);
    },

    async settleAttempt(input) {
      const parts = await evaluate(SETTLE_SCRIPT, sideKeys(input), [
        input.ownerUserId,
        input.projectId,
        input.conversationId,
        input.lease.ownerToken,
        input.lease.taskId,
        String(input.lease.expectedRevision),
        input.final ? "failed_final" : "failed_retryable",
        JSON.stringify(storedFailure(input.failure)),
        String(input.lease.stateExpiresAt.getTime())
      ]);
      if (parts[0] === "SETTLED") return { kind: "settled" };
      if (parts[0] === "FENCE_MISS") return { kind: "fence_miss" };
      if (parts[0] === "NOT_FOUND") return { kind: "not_found" };
      throw new DirectorSideStoreContractError(`settle Lua 未知结果：${String(parts[0])}`);
    },

    async abandonAttempt(input) {
      const parts = await evaluate(ABANDON_SCRIPT, sideKeys(input), [
        input.ownerUserId,
        input.projectId,
        input.conversationId,
        input.activeTurn.ownerToken,
        input.activeTurn.taskId,
        String(input.expiresAt.getTime())
      ]);
      if (parts[0] === "ABANDONED") return { kind: "abandoned" };
      if (parts[0] === "FENCE_MISS") return { kind: "fence_miss" };
      if (parts[0] === "NOT_FOUND") return { kind: "not_found" };
      throw new DirectorSideStoreContractError(`abandon Lua 未知结果：${String(parts[0])}`);
    },

    async closeThread(input) {
      const parts = await evaluate(CLOSE_SCRIPT, sideKeys(input), [
        input.ownerUserId,
        input.projectId,
        input.conversationId,
        String(input.now.getTime())
      ]);
      if (parts[0] === "CLOSED_OWNED") return { closedOwnedThread: true };
      if (parts[0] === "CLOSED_OTHER") return { closedOwnedThread: false };
      throw new DirectorSideStoreContractError(`close Lua 未知结果：${String(parts[0])}`);
    }
  };
}
