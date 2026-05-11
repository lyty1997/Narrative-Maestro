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

export interface TenantContext {
  readonly tenantId: TenantId;
  readonly userId: UserId;
}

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
