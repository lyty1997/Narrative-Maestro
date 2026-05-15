import { randomBytes } from "node:crypto";

// Brand 是 TypeScript 里的“编译期标签”：
// 运行时仍然是 string，但编译器会把 UserId / ProjectId / TenantId 当成不同类型。
// 可以类比 C 里给不同资源句柄封装不同 struct，避免把 fd 当 pid 传错。
export type Brand<Value, Name extends string> = Value & { readonly __brand: Name };

export type UserId = Brand<string, "UserId">;
export type TenantId = Brand<string, "TenantId">;
export type ProjectId = Brand<string, "ProjectId">;
export type ChapterId = Brand<string, "ChapterId">;
export type UsageEventId = Brand<string, "UsageEventId">;
export type QuotaBucketId = Brand<string, "QuotaBucketId">;
export type TraceId = Brand<string, "TraceId">;

export type CurrencyCode = "CNY";

export type ProjectStatus =
  | "INSPIRATION"
  | "OUTLINE"
  | "RULES"
  | "KG"
  | "WRITING"
  | "COMPLETED"
  | "ONBOARDING"
  | "IMPORT_ANALYSIS";

export type ChapterStatus =
  | "BACKLOG"
  | "DRAFTING"
  | "REVIEWING"
  | "USER_REVIEW"
  | "APPROVED"
  | "REVISING"
  | "BLOCKED";

export type DraftSubstate = null | "streaming" | "paused" | "done";

export type GuidanceLevel = "guided" | "balanced" | "autonomous";

export type LlmTaskKind =
  | "director_chat"
  | "writer_chapter_draft"
  | "reviewer_textual"
  | "reviewer_structural"
  | "graphbuilder_extract"
  | "extension_stylist"
  | "import_analysis"
  | "test_mock";

export type LlmCallStatus = "succeeded" | "failed" | "partial_failed";

export type QuotaScope = "user" | "project";

// TenantContext 是所有业务读写的最小安全凭证。
// NextAuth 只证明“当前登录用户是谁”，TenantContext 进一步说明“他正在哪个租户里操作”。
// 类比 Linux 里进程的 credential：后续访问文件/内存对象前，都要带着这份身份上下文做权限检查。
export interface TenantContext {
  readonly tenantId: TenantId;
  readonly userId: UserId;
}

const BYTE_TO_HEX = Array.from({ length: 256 }, (_, index) => index.toString(16).padStart(2, "0"));

// UUIDv7 把毫秒时间戳放在高位，随机数放在低位。
// 这像内核里按时间递增的日志序号：既能全局唯一，又比 UUIDv4 更适合数据库 B-tree 追加写入。
export function createUuidV7(nowMs: number = Date.now()): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new Error("nowMs must be a non-negative safe integer");
  }
  const bytes = randomBytes(16);
  const timestamp = BigInt(nowMs);
  bytes[0] = Number((timestamp >> 40n) & 0xffn);
  bytes[1] = Number((timestamp >> 32n) & 0xffn);
  bytes[2] = Number((timestamp >> 24n) & 0xffn);
  bytes[3] = Number((timestamp >> 16n) & 0xffn);
  bytes[4] = Number((timestamp >> 8n) & 0xffn);
  bytes[5] = Number(timestamp & 0xffn);
  const versionByte = bytes[6];
  const variantByte = bytes[8];
  if (versionByte === undefined || variantByte === undefined) {
    throw new Error("failed to allocate UUIDv7 random bytes");
  }
  bytes[6] = (versionByte & 0x0f) | 0x70;
  bytes[8] = (variantByte & 0x3f) | 0x80;

  const hex = Array.from(bytes, (byte) => BYTE_TO_HEX[byte]).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// 这些构造函数是 ID 进入系统边界时的窄门。
// 现在只做非空校验；后续若要强制 UUIDv7 格式，可在这里统一收紧，而不用到处改业务代码。
function assertNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new Error(`${label} must not be empty`);
  }
}

export function userId(value: string): UserId {
  assertNonEmpty(value, "userId");
  return value as UserId;
}

export function tenantId(value: string): TenantId {
  assertNonEmpty(value, "tenantId");
  return value as TenantId;
}

export function projectId(value: string): ProjectId {
  assertNonEmpty(value, "projectId");
  return value as ProjectId;
}

export function chapterId(value: string): ChapterId {
  assertNonEmpty(value, "chapterId");
  return value as ChapterId;
}

export function usageEventId(value: string): UsageEventId {
  assertNonEmpty(value, "usageEventId");
  return value as UsageEventId;
}

export function quotaBucketId(value: string): QuotaBucketId {
  assertNonEmpty(value, "quotaBucketId");
  return value as QuotaBucketId;
}

export function traceId(value: string): TraceId {
  assertNonEmpty(value, "traceId");
  return value as TraceId;
}
