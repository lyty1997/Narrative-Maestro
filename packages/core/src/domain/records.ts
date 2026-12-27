/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义领域记录及其领域类型约束。
 */

/**
 * Domain record（camelCase，服务端内部）——映射 PostgreSQL 行（migration 0001）。
 * 对齐 `docs/backend/data/data-model.md` + `packages/core/migrations/0001_business_foundation.sql`。
 *
 * 这是 domain 形状，不是 wire DTO；A.05 落 Drizzle 时补「Drizzle $inferSelect == 本 record」一致性测试。
 * microunits：PG 列是 bigint，M1 用 number（§1.5.1 安全区间，远低于 2^53）。
 */
import type { WritingBasis, WritingReference } from "./director-writing.ts";
import type {
  ChapterStatus,
  CurrencyCode,
  DraftSubstate,
  GuidanceLevel,
  OperationType,
  ProjectStatus,
  TaskKind,
  UUIDv7
} from "@narrative-maestro/shared";

import type {
  ChapterId,
  ConversationId,
  ConversationMessageId,
  OutlineId,
  ProjectId,
  RuleId,
  StoryArcId,
  TenantId,
  UserId,
  VolumeId
} from "../context.ts";

// projects 表
export interface ProjectRecord {
  id: ProjectId;
  tenantId: TenantId;
  title: string;
  templateId: string; // PG text（非 enum）；service 出入口按 TemplateId 校验
  status: ProjectStatus;
  guidanceLevel: GuidanceLevel;
  autoAdvance: boolean;
  modelPreferences: Readonly<Record<string, unknown>>;
  styleConfig: Readonly<Record<string, unknown>>;
  monthlyCostLimitMicrounits: number;
  currency: CurrencyCode;
  gitRepoPath: string; // 内部字段，映射 wire 时剔除
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// outlines：稳定节点 ID 与同项目 parent；排序键可重编号，不能用作节点身份。
export interface OutlineRecord {
  id: OutlineId;
  tenantId: TenantId;
  projectId: ProjectId;
  parentId: OutlineId | null;
  orderIndex: number;
  nodeType: string;
  title: string;
  body: string;
  metadata: Readonly<Record<string, unknown>>;
  revision: number;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// conversations：M1 每项目恰好一条服务端主会话；revision/lastMessageId 是持久化 fencing 尾指针。
export interface ConversationRecord {
  id: ConversationId;
  tenantId: TenantId;
  projectId: ProjectId;
  revision: number;
  lastMessageId: ConversationMessageId | null;
  contextSnapshot: Readonly<Record<string, unknown>>;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type ConversationMessageRole = "user" | "director";

// conversation_messages：正文逐行保存；同 task 的 user/director 通过 replyToMessageId 精确配对。
export interface ConversationMessageRecord {
  workspaceContext?: WritingBasis | null;
  proposal?: WritingReference | null;
  id: ConversationMessageId;
  tenantId: TenantId;
  projectId: ProjectId;
  conversationId: ConversationId;
  sequence: number;
  role: ConversationMessageRole;
  content: string;
  taskId: UUIDv7;
  replyToMessageId: ConversationMessageId | null;
  createdAt: Date;
}

// volumes 表（M1 每个项目至少有一条 active volume_number=1 的真实默认卷）
export interface VolumeRecord {
  id: VolumeId;
  tenantId: TenantId;
  projectId: ProjectId;
  volumeNumber: number;
  title: string;
  goal: string;
  conflict: string;
  climax: string;
  hook: string;
  chapterRange: string; // PG int4range canonical 字面量，如 "[1,100001)"
  relatedPlotlines: readonly UUIDv7[];
  metadata: Readonly<Record<string, unknown>>;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// rules 表（每章一份 active 细纲/写作约束；revision 为 W+ 乐观锁）
export interface RuleRecord {
  id: RuleId;
  tenantId: TenantId;
  projectId: ProjectId;
  volumeId: VolumeId;
  chapterNumber: number;
  detailedOutline: string;
  writingConstraints: Readonly<Record<string, unknown>>;
  hookDesign: Readonly<Record<string, unknown>>;
  revision: number;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type SourceRange = Readonly<
  { start: number; end: number } & (
    | { source: "author" | "unknown" }
    | { source: "writer" | "external_cli"; sourceId: string; sourceStart: number }
  )
>;

// chapters 表（正文走 git，不在此表）
export interface ChapterRecord {
  id: ChapterId;
  tenantId: TenantId;
  projectId: ProjectId;
  volumeId: VolumeId; // chapters.volume_id；真实卷 UUID，NOT NULL + 同 tenant/project 复合 FK
  chapterNumber: number;
  /** 持久化的仓库相对路径，与可变的目录和显示号无关。 */
  readonly filePath: string;
  title: string;
  status: ChapterStatus;
  draftSubstate: DraftSubstate; // null | 'streaming' | 'paused' | 'done'
  gitRef: string | null;
  /** 当前正式版本。旧文件证据不足时留空，不可据此猜测批准。 */
  currentVersionId: UUIDv7 | null;
  storyArcId: StoryArcId | null; // chapters.story_arc_id；story_arcs 表 M1 未建，列可空、暂无 FK，一般为 null
  summary: string | null; // chapters.summary；章节摘要，创建时 null，由后续流程回填
  draftContentTemp: string | null;
  readonly draftSources?: readonly SourceRange[] | null;
  draftRevision: number; // NOT NULL DEFAULT 1；「无草稿」用 has_unpublished_draft 表示（不靠 null）
  draftSessionId: UUIDv7 | null;
  draftUpdatedAt: Date | null;
  draftBaseChapterRevision: number | null;
  draftBaseGitRef: string | null;
  revision: number;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// chapter_versions 表
export interface ChapterVersionRecord {
  id: UUIDv7;
  tenantId: TenantId;
  projectId: ProjectId;
  chapterId: ChapterId;
  gitRef: string;
  source: string; // 'writer' | 'author' | 'revert'（PG text）
  note: string | null;
  createdByUserId: UserId;
  createdAt: Date;
}

// tenants 表
export interface TenantRecord {
  id: TenantId;
  name: string;
  ownerUserId: UserId;
  plan: string; // 'free'（M1）
  createdAt: Date;
}

// tenant_members 表
export interface TenantMemberRecord {
  tenantId: TenantId;
  userId: UserId;
  role: "owner"; // tenant_role enum，M1 仅 owner
  joinedAt: Date;
}

// users 表（NextAuth 兼容；M1 方案甲由后端 AuthRepository 直接读写）
export interface UserRecord {
  id: UserId;
  name: string | null;
  email: string;
  emailVerified: Date | null;
  image: string | null;
  timezone: string; // IANA 时区，默认 Asia/Shanghai；计量 period_month 按它对齐当月
  createdAt: Date;
  updatedAt: Date;
}

// llm_usage_events 表（append-only 计量流水）
export type LlmCallStatus = "succeeded" | "failed" | "partial_failed";
export interface LlmUsageEventRecord {
  id: UUIDv7;
  tenantId: TenantId;
  userId: UserId;
  projectId: ProjectId | null;
  chapterId: ChapterId | null;
  callId: string; // 本次 provider 调用唯一 ID
  taskId: string; // Orchestrator 任务边界 ID（Layer C）
  taskKind: TaskKind; // 任务类型（计费归属维度）；真相源 context-orchestrator-spec §3.1
  provider: string;
  modelRequested: string;
  modelUsed: string;
  status: LlmCallStatus;
  isByok: boolean; // 是否用户自带 key；M1 恒 false
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheCreationTokens: number;
  costMicrounits: number;
  currency: CurrencyCode;
  traceId: string;
  errorCode: string | null;
  periodMonth: string; // date（YYYY-MM-DD），按 user.timezone 对齐当月 1 日
  occurredAt: Date;
}

// quota_monthly_buckets 表（可由 usage 重算，非真相源）
export type QuotaScope = "user" | "project";
export interface QuotaMonthlyBucketRecord {
  id: UUIDv7;
  tenantId: TenantId;
  userId: UserId;
  projectId: ProjectId | null;
  scope: QuotaScope;
  periodMonth: string;
  inputTokensConsumed: number;
  outputTokensConsumed: number;
  cacheHitTokensConsumed: number;
  cacheCreationTokensConsumed: number;
  costConsumedMicrounits: number;
  currency: CurrencyCode;
  tokenLimitInput: number | null;
  tokenLimitOutput: number | null;
  costLimitMicrounits: number | null;
  warnThresholdReached: boolean;
  hardLimitReached: boolean;
  recomputedAt: Date | null;
  updatedAt: Date;
}

// event_store 表（不可变事件流；详见 eventstore-spec §3.1）
export interface EntityRef {
  kind: string;
  id: string;
}
export type ActorType = "system" | "user" | "director" | "writer" | "reviewer" | "graphbuilder" | "stylist";
export interface EventStoreRecord {
  eventId: UUIDv7;
  tenantId: TenantId;
  projectId: ProjectId;
  streamId: string;
  streamRevision: number;
  kind: string;
  kindVersion: number;
  actorType: ActorType;
  actorId: UUIDv7 | null;
  entityRef: EntityRef;
  payload: unknown;
  causeEventId: UUIDv7 | null;
  gitRef: string | null;
  traceId: string | null;
  createdAt: Date;
}

// idempotency_keys 表（F9 后：operation_type 单列，无 method/route_scope）
export type IdempotencyStatus = "processing" | "succeeded" | "failed_retryable" | "failed_final";
export interface IdempotencyRecord {
  id: UUIDv7;
  tenantId: TenantId;
  userId: UserId;
  operationType: OperationType;
  idempotencyKey: string;
  requestHash: string;
  operationContext: unknown; // nullable jsonb；需要恢复身份的 operation 由专属 decoder 收窄
  status: IdempotencyStatus;
  responseStatus: number | null; // 首次成功/失败的 status 语义（§6.6/§7.2 business-consistent replay，非逐字节）
  responseBody: unknown; // 首次的资源快照 / 错误体（非完整 HTTP envelope；meta 不入库，replay 用当次请求重新生成）
  resourceType: string | null;
  resourceId: UUIDv7 | null;
  errorCode: string | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
