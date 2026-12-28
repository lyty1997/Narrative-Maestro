/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Drizzle 数据库表、枚举与关系镜像。
 */

/**
 * Drizzle 类型化 schema：migration 0001 的「查询层镜像」。
 *
 * 真相源仍是手写的 `migrations/0001_business_foundation.sql`（索引 / 约束 / RLS / 触发器以它为准）；
 * 本文件只把「表 + 列类型 + 枚举」翻成 Drizzle 类型，供 Repository（A.05-4）写带类型的查询。
 * 二者一致性由测试守护：枚举值由 `tests/core/db/schema-enum-consistency.test.ts`（Drizzle pgEnum == migration CREATE TYPE == 契约 zod 枚举）；
 * 列名 / 可空由 `tests/db-integration/schema-guards.test.ts`（Drizzle 列 vs 真 PG pg_catalog）。类型 / 默认值仍需人工与 migration 核对。
 *
 * 手写迁移是约束真相源，不用 drizzle-kit 生成 migration。仅镜像有专项一致性测试的 L2 CHECK。
 * auth 表：M1 方案甲后端自管 session，故 `users` / `sessions` 镜像在此（供 AuthRepository 写带类型查询）；
 * `accounts` / `verification_tokens`（OAuth / 邮箱验证）M1 不用，留 Phase 2 接 NextAuth 时补，暂不在 core schema。
 */
import type {
  WritingBasis,
  WritingReference,
  WritingAction,
  WritingPlan,
  WritingStatus
} from "../domain/director-writing.ts";
import { sql } from "drizzle-orm";
import type {
  MaterialOriginal,
  MaterialKind,
  ReferencePurpose,
  StageOperation,
  RetentionOperation
} from "../repositories/material-history.ts";
import type { SourceRange } from "../domain/records.ts";
import type { PlanOriginal } from "../repositories/material-repository.ts";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  bigint,
  boolean,
  char,
  check,
  customType,
  date,
  integer,
  smallint,
  numeric,
  jsonb,
  pgEnum,
  pgTable,
  pgView,
  primaryKey,
  text,
  timestamp,
  uuid
} from "drizzle-orm/pg-core";

// citext：大小写不敏感文本（email 用）。Drizzle 无内建 citext，用 customType 映射到 PG 的 citext 列类型。
const citext = customType<{ data: string }>({
  dataType() {
    return "citext";
  }
});

// int4range：postgres.js 以 canonical range 字面量读写（如 "[1,100001)"）；domain 保持 string，
// 避免在查询层另造与 PostgreSQL 上下界/开闭区间语义不等价的对象模型。
const int4range = customType<{ data: string; driverData: string }>({
  dataType() {
    return "int4range";
  }
});

// ── 枚举（与 migration 0001 的 CREATE TYPE ... AS ENUM 严格对应；一致性测试逐字段比对）──
export const tenantRoleEnum = pgEnum("tenant_role", ["owner"]);
export const projectStatusEnum = pgEnum("project_status", [
  "INSPIRATION",
  "OUTLINE",
  "RULES",
  "KNOWLEDGE_GRAPH",
  "WRITING",
  "COMPLETED",
  "ONBOARDING",
  "IMPORT_ANALYSIS"
]);
export const guidanceLevelEnum = pgEnum("guidance_level", ["guided", "balanced", "autonomous"]);
export const chapterStatusEnum = pgEnum("chapter_status", [
  "BACKLOG",
  "DRAFTING",
  "REVIEWING",
  "USER_REVIEW",
  "APPROVED",
  "REVISING",
  "BLOCKED"
]);
export const draftSubstateEnum = pgEnum("draft_substate", ["streaming", "paused", "done"]);
export const llmCallStatusEnum = pgEnum("llm_call_status", ["succeeded", "failed", "partial_failed"]);
export const quotaScopeEnum = pgEnum("quota_scope", ["user", "project"]);
export const currencyCodeEnum = pgEnum("currency_code", ["CNY"]);
export const idempotencyStatusEnum = pgEnum("idempotency_status", [
  "processing",
  "succeeded",
  "failed_retryable",
  "failed_final"
]);
export const conversationMessageRoleEnum = pgEnum("conversation_message_role", ["user", "director"]);
export const reviewConclusionEnum = pgEnum("review_conclusion", [
  "pass",
  "proceed_with_issues",
  "must_revise",
  "must_rollback"
]);
export const reviewOverallRecommendationEnum = pgEnum("review_overall_recommendation", [
  "continue",
  "local_revise",
  "rewrite_chapter",
  "rollback_outline"
]);

// ── 表（仅 core Repository 触及的认证 + 业务表）──

// 认证用户表（NextAuth 兼容；M1 方案甲由后端 AuthRepository 直接读写）。
export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  name: text("name"),
  email: citext("email").notNull().unique(),
  emailVerified: timestamp("email_verified", { withTimezone: true }),
  image: text("image"),
  timezone: text("timezone").notNull().default("Asia/Shanghai"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

// 数据库 session 表（NextAuth 兼容形态：session_token / user_id / expires）。
// M1 方案甲：后端 dev-login 写一行 + 下发 cookie，auth-boundary 读 cookie 查这张表验 session。
export const sessions = pgTable("sessions", {
  sessionToken: text("session_token").primaryKey(),
  userId: uuid("user_id").notNull(),
  expires: timestamp("expires", { withTimezone: true }).notNull()
});

export const inviteCodes = pgTable("invite_codes", {
  digest: text("digest").primaryKey(),
  email: citext("email").notNull(),
  purpose: text("purpose").notNull(),
  targetUser: uuid("target_user"),
  targetSpace: uuid("target_space"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedBy: uuid("used_by"),
  usedAt: timestamp("used_at", { withTimezone: true })
});

export const originCredentials = pgTable("origin_credentials", {
  userId: uuid("user_id").primaryKey(),
  ownerSpace: uuid("owner_space").notNull(),
  salt: text("salt").notNull(),
  passwordDigest: text("password_digest").notNull(),
  algorithm: text("algorithm").notNull()
});

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
  ownerUserId: uuid("owner_user_id")
    .notNull()
    .references(() => users.id),
  plan: text("plan").notNull().default("free"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const tenantMembers = pgTable(
  "tenant_members",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: tenantRoleEnum("role").notNull().default("owner"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.userId] })]
);

export const webAuthorCredentials = pgTable(
  "web_author_credentials",
  {
    tenantId: uuid("tenant_id").notNull(),
    userId: uuid("user_id").notNull(),
    setupDigest: text("setup_digest"),
    setupVersion: uuid("setup_version"),
    setupUntil: timestamp("setup_until", { withTimezone: true }),
    salt: text("salt"),
    passwordDigest: text("password_digest"),
    algorithm: text("algorithm")
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.userId] })]
);

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey(),
  // 核心业务链 FK 用 RESTRICT（禁用户请求触发 cascade 物理删除；hard purge 走受控 maintenance）。
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  title: text("title").notNull(),
  templateId: text("template_id").notNull(),
  status: projectStatusEnum("status").notNull().default("INSPIRATION"),
  guidanceLevel: guidanceLevelEnum("guidance_level").notNull().default("balanced"),
  autoAdvance: boolean("auto_advance").notNull().default(false),
  modelPreferences: jsonb("model_preferences").$type<Record<string, unknown>>().notNull().default({}),
  styleConfig: jsonb("style_config").$type<Record<string, unknown>>().notNull().default({}),
  monthlyCostLimitMicrounits: bigint("monthly_cost_limit_microunits", { mode: "number" })
    .notNull()
    .default(30000000),
  currency: currencyCodeEnum("currency").notNull().default("CNY"),
  gitRepoPath: text("git_repo_path").notNull(),
  catalogRevision: integer("catalog_revision").notNull().default(1),
  storyOrderRevision: integer("story_order_revision").notNull().default(1),
  chapterNumbering: text("chapter_numbering")
    .$type<"continuous" | "per_volume">()
    .notNull()
    .default("continuous"),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const outlines = pgTable("outlines", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  // 实际归属由 migration 的 tenant/project 和 tenant/project/parent 复合 FK 保证。
  projectId: uuid("project_id").notNull(),
  parentId: uuid("parent_id"),
  orderIndex: integer("order_index").notNull(),
  nodeType: text("node_type").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  metadata: jsonb("metadata").notNull().default({}),
  revision: integer("revision").notNull().default(1),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const conversations = pgTable("conversations", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "restrict" }),
  revision: integer("revision").notNull().default(0),
  // 真 PG 使用 tenant/project/conversation 复合 FK；镜像只保留列形状，约束以 migration 0008 为准。
  lastMessageId: uuid("last_message_id"),
  contextSnapshot: jsonb("context_snapshot").$type<Record<string, unknown>>().notNull().default({}),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const conversationMessages = pgTable("conversation_messages", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "restrict" }),
  conversationId: uuid("conversation_id")
    .notNull()
    .references(() => conversations.id, { onDelete: "restrict" }),
  sequence: integer("sequence").notNull(),
  workspaceContext: jsonb("workspace_context").$type<WritingBasis>(),
  proposal: jsonb("proposal").$type<WritingReference>(),
  role: conversationMessageRoleEnum("role").notNull(),
  content: text("content").notNull(),
  taskId: uuid("task_id").notNull(),
  // 真 PG 使用同 tenant/project/conversation 的复合自引用 FK；此处简单自引用只供 Drizzle 推断。
  replyToMessageId: uuid("reply_to_message_id").references((): AnyPgColumn => conversationMessages.id, {
    onDelete: "restrict"
  }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const directorWritings = pgTable("director_writings", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  projectId: uuid("project_id").notNull(),
  chapterId: uuid("chapter_id").notNull(),
  conversationId: uuid("conversation_id").notNull(),
  replyId: uuid("reply_id").notNull().unique(),
  writerTaskId: uuid("writer_task_id").notNull().unique(),
  traceId: uuid("trace_id").notNull(),
  action: text("action").$type<WritingAction>().notNull(),
  plan: jsonb("plan").$type<WritingPlan>().notNull(),
  basis: jsonb("basis").$type<WritingBasis>().notNull(),
  status: text("status").$type<WritingStatus>().notNull().default("queued"),
  generation: integer("generation").notNull().default(0),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, precision: 3 }),
  failureCode: text("failure_code"),
  resultText: text("result_text"),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow()
});

export const writingAttempts = pgTable("writing_attempts", {
  callId: uuid("call_id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  projectId: uuid("project_id").notNull(),
  writerTaskId: uuid("writer_task_id").notNull(),
  generation: integer("generation").notNull(),
  attemptNo: integer("attempt_no").notNull(),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  periodMonth: date("period_month").notNull(),
  maxInputTokens: integer("max_input_tokens").notNull(),
  maxOutputTokens: integer("max_output_tokens").notNull(),
  pricing: jsonb("pricing").notNull(),
  reservedMicrounits: bigint("reserved_microunits", { mode: "number" }).notNull().default(0),
  usageId: uuid("usage_id").unique(),
  finishReason: text("finish_reason"),
  responseSeen: boolean("response_seen").notNull().default(false),
  unexecutedReceipt: uuid("unexecuted_receipt").unique(),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true, precision: 3 })
});

export const volumes = pgTable("volumes", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "restrict" }),
  volumeNumber: integer("volume_number").notNull(),
  title: text("title").notNull(),
  goal: text("goal").notNull().default(""),
  conflict: text("conflict").notNull().default(""),
  climax: text("climax").notNull().default(""),
  hook: text("hook").notNull().default(""),
  chapterRange: int4range("chapter_range").notNull(),
  relatedPlotlines: jsonb("related_plotlines").$type<readonly string[]>().notNull().default([]),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const rules = pgTable("rules", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "restrict" }),
  volumeId: uuid("volume_id")
    .notNull()
    .references(() => volumes.id, { onDelete: "restrict" }),
  chapterNumber: integer("chapter_number").notNull(),
  detailedOutline: text("detailed_outline").notNull(),
  writingConstraints: jsonb("writing_constraints").$type<Record<string, unknown>>().notNull().default({}),
  hookDesign: jsonb("hook_design").$type<Record<string, unknown>>().notNull().default({}),
  revision: integer("revision").notNull().default(1),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

const pointIdentity = () => ({
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  projectId: uuid("project_id").notNull()
});
const materialRevision = () => ({
  kind: text("kind").$type<MaterialKind>().notNull(),
  materialId: uuid("material_id").notNull(),
  revision: integer("revision").notNull(),
  chapterRevision: integer("chapter_revision"),
  catalogRevision: integer("catalog_revision").notNull()
});
export const materialSnapshots = pgTable("material_snapshots", {
  ...pointIdentity(),
  ...materialRevision(),
  original: jsonb("original").$type<MaterialOriginal>().notNull(),
  sourceRanges: jsonb("source_ranges").$type<readonly SourceRange[]>().notNull(),
  chapterId: uuid("chapter_id").generatedAlwaysAs(sql`CASE WHEN kind='manuscript' THEN material_id END`),
  outlineId: uuid("outline_id").generatedAlwaysAs(sql`CASE WHEN kind='outline' THEN material_id END`),
  ruleId: uuid("rule_id").generatedAlwaysAs(sql`CASE WHEN kind='chapter_plan' THEN material_id END`),
  versionId: uuid("version_id").generatedAlwaysAs(sql`(original->>'versionId')::uuid`),
  gitRef: text("git_ref").generatedAlwaysAs(sql`original->>'gitRef'`)
});
export const materialPoints = pgTable("material_points", {
  ...pointIdentity(),
  snapshotId: uuid("snapshot_id").notNull(),
  operation: text("operation").$type<RetentionOperation>().notNull(),
  name: text("name"),
  traceId: uuid("trace_id"),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow()
});
export const draftAdoptions = pgTable("draft_adoptions", {
  ...pointIdentity(),
  chapterId: uuid("chapter_id").notNull(),
  writingId: uuid("writing_id"),
  cliContributionId: uuid("cli_contribution_id"),
  beforeVersionId: uuid("before_version_id").notNull(),
  chapterRevision: integer("chapter_revision").notNull(),
  draftRevision: integer("draft_revision").notNull(),
  resultRevision: integer("result_revision").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow()
});
export const materialReferences = pgTable(
  "material_references",
  {
    tenantId: uuid("tenant_id").notNull(),
    userId: uuid("user_id").notNull(),
    projectId: uuid("project_id").notNull(),
    kind: text("kind").$type<MaterialKind>().notNull(),
    materialId: uuid("material_id").notNull(),
    purpose: text("purpose").$type<ReferencePurpose>().notNull(),
    referenceId: uuid("reference_id").notNull(),
    snapshotId: uuid("snapshot_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow()
  },
  (t) => [
    primaryKey({
      columns: [t.tenantId, t.userId, t.projectId, t.kind, t.materialId, t.purpose, t.referenceId]
    })
  ]
);
export const materialStages = pgTable("material_stages", {
  ...pointIdentity(),
  kind: text("kind").$type<MaterialKind>().notNull(),
  materialId: uuid("material_id").notNull(),
  editDay: date("edit_day").notNull(),
  snapshotId: uuid("snapshot_id").notNull(),
  operation: text("operation").$type<StageOperation>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull()
});
export const materialHistory = pgView("material_history", {
  ...pointIdentity(),
  ...materialRevision(),
  snapshotId: uuid("snapshot_id"),
  chapterId: uuid("chapter_id"),
  operation: text("operation").$type<RetentionOperation | StageOperation | "link">().notNull(),
  name: text("name"),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull()
}).existing();

export const materialVersions = pgTable("material_versions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  projectId: uuid("project_id").notNull(),
  ruleId: uuid("rule_id").notNull(),
  chapterId: uuid("chapter_id").notNull(),
  revision: integer("revision").notNull(),
  chapterRevision: integer("chapter_revision").notNull(),
  catalogRevision: integer("catalog_revision").notNull(),
  operation: text("operation").$type<"link">().notNull(),
  original: jsonb("original").$type<PlanOriginal>().notNull(),
  traceId: uuid("trace_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow()
});

export const chapters = pgTable(
  "chapters",
  {
    id: uuid("id").primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    // volume_id：真实卷 UUID，0003 已为旧数据回填默认卷并收紧 NOT NULL + 同 tenant/project 复合 FK。
    volumeId: uuid("volume_id")
      .notNull()
      .references(() => volumes.id, { onDelete: "restrict" }),
    chapterNumber: integer("chapter_number").notNull(),
    filePath: text("file_path")
      .generatedAlwaysAs(
        sql`'chapters/v01/ch' || repeat('0', greatest(0, 3-length(chapter_number::text))) || chapter_number::text || '.md'`
      )
      .notNull(),
    catalogPosition: integer("catalog_position").notNull(),
    importedNumber: text("imported_number"),
    inMainOrder: boolean("in_main_order").notNull().default(true),
    inStory: boolean("in_story").notNull().default(true),
    title: text("title").notNull(),
    status: chapterStatusEnum("status").notNull().default("BACKLOG"),
    draftSubstate: draftSubstateEnum("draft_substate"),
    gitRef: text("git_ref"),
    currentVersionId: uuid("current_version_id"),
    storyArcId: uuid("story_arc_id"),
    summary: text("summary"),
    draftContentTemp: text("draft_content_temp"),
    draftSources: jsonb("draft_sources").$type<readonly SourceRange[]>(),
    // draft_revision：草稿乐观锁，与主行 revision 分离，初值 1。
    draftRevision: integer("draft_revision").notNull().default(1),
    draftSessionId: uuid("draft_session_id"),
    draftUpdatedAt: timestamp("draft_updated_at", { withTimezone: true }),
    draftBaseChapterRevision: integer("draft_base_chapter_revision"),
    draftBaseGitRef: text("draft_base_git_ref"),
    revision: integer("revision").notNull().default(1),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    check(
      "chapters_draft_consistency",
      sql`num_nonnulls(${table.draftContentTemp}, ${table.draftSessionId}, ${table.draftUpdatedAt}) IN (0, 3)`
    ),
    check(
      "chapters_draft_base_consistency",
      sql`(${table.draftBaseChapterRevision} IS NULL AND ${table.draftBaseGitRef} IS NULL)
        OR (${table.draftContentTemp} IS NOT NULL AND ${table.draftBaseChapterRevision} IS NOT NULL
            AND ${table.draftBaseChapterRevision} > 0
            AND (${table.draftBaseGitRef} IS NULL OR ${table.draftBaseGitRef} ~ '^[0-9a-fA-F]{7,64}$'))`
    )
  ]
);

export const chapterDecisions = pgTable("chapter_decisions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  projectId: uuid("project_id").notNull(),
  chapterId: uuid("chapter_id").notNull(),
  userId: uuid("user_id").notNull(),
  versionId: uuid("version_id").notNull(),
  gitRef: text("git_ref").notNull(),
  mode: text("mode").$type<"reviewed" | "direct" | "imported" | "invalidated">().notNull(),
  reviewReportId: uuid("review_report_id"),
  approvedEventId: uuid("approved_event_id"),
  invalidatesId: uuid("invalidates_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const chapterVersions = pgTable("chapter_versions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "restrict" }),
  chapterId: uuid("chapter_id")
    .notNull()
    .references(() => chapters.id, { onDelete: "restrict" }),
  gitRef: text("git_ref").notNull(),
  source: text("source").notNull(),
  note: text("note"),
  createdByUserId: uuid("created_by_user_id")
    .notNull()
    .references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const reviewReports = pgTable("review_reports", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "restrict" }),
  chapterId: uuid("chapter_id")
    .notNull()
    .references(() => chapters.id, { onDelete: "restrict" }),
  reviewedChapterRevision: integer("reviewed_chapter_revision").notNull(),
  reviewedGitRef: text("reviewed_git_ref").notNull(),
  reviewedRuleId: uuid("reviewed_rule_id"),
  reviewedRuleRevision: integer("reviewed_rule_revision"),
  reviewedAuthorIntentIds: uuid("reviewed_author_intent_ids").array(),
  conclusion: reviewConclusionEnum("conclusion").notNull(),
  overallRecommendation: reviewOverallRecommendationEnum("overall_recommendation").notNull(),
  // JSONB 列故意保持 unknown：Repository 读写都必须经 ReviewReportRecordSchema 收窄，
  // 不把 Drizzle 的编译期 $type 误当成运行时持久化边界。
  issues: jsonb("issues").$type<unknown>().notNull().default([]),
  crossChapterSignals: jsonb("cross_chapter_signals").$type<unknown>().notNull().default([]),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  // 新表直接限定毫秒精度，与 JS Date cursor 完全对齐，避免微秒被截断导致 keyset 跳页。
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow()
});

export const eventStore = pgTable("event_store", {
  eventId: uuid("event_id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "restrict" }),
  streamId: text("stream_id").notNull(),
  streamRevision: integer("stream_revision").notNull(),
  chapterStreamKey: text("chapter_stream_key").generatedAlwaysAs(
    sql`CASE WHEN octet_length(stream_id) = 44 AND lower(left(stream_id, 8)) = 'chapter:' THEN lower(stream_id) END`
  ),
  reviewStreamKey: text("review_stream_key").generatedAlwaysAs(
    sql`CASE WHEN kind = 'review.auto_requested' AND octet_length(stream_id) = 44 THEN lower(stream_id) END`
  ),
  reviewEntityKey: text("review_entity_key").generatedAlwaysAs(
    sql`CASE WHEN kind = 'review.auto_requested' AND octet_length(entity_ref->>'id') = 36 THEN lower(entity_ref->>'id') END`
  ),
  reviewPayloadKey: text("review_payload_key").generatedAlwaysAs(
    sql`CASE WHEN kind = 'review.auto_requested' AND octet_length(payload->>'chapter_id') = 36 THEN lower(payload->>'chapter_id') END`
  ),
  kind: text("kind").notNull(),
  kindVersion: integer("kind_version").notNull().default(1),
  actorType: text("actor_type"),
  actorId: uuid("actor_id"),
  entityRef: jsonb("entity_ref").$type<{ kind: string; id: string }>(),
  // payload 形状按事件 kind 各异（写入前由 service 用 zod 按 kind 校验），故 domain 与列均为 unknown。
  payload: jsonb("payload").$type<unknown>().notNull(),
  // 自引用 FK：因果链 cause_event_id → event_store.event_id；Drizzle 自引用须显式 AnyPgColumn 返回标注。
  causeEventId: uuid("cause_event_id").references((): AnyPgColumn => eventStore.eventId),
  gitRef: text("git_ref"),
  traceId: text("trace_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const autoReviewScanWorkset = pgTable("auto_review_scan_workset", {
  requestId: uuid("request_id")
    .primaryKey()
    .references(() => eventStore.eventId, { onDelete: "restrict" }),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  generation: uuid("generation").notNull().defaultRandom()
});

export const legacyReviewUnresolved = pgTable("legacy_review_unresolved", {
  chapterId: uuid("chapter_id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  projectId: uuid("project_id").notNull(),
  chapterRevision: integer("chapter_revision").notNull(),
  gitRef: text("git_ref"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
});

export const llmGatewayAttempts = pgTable("llm_gateway_attempts", {
  callId: uuid("call_id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  projectId: uuid("project_id"),
  chapterId: uuid("chapter_id"),
  requestId: uuid("request_id").notNull(),
  attemptNo: smallint("attempt_no").notNull(),
  taskId: uuid("task_id").notNull(),
  taskKind: text("task_kind").notNull(),
  traceId: uuid("trace_id").notNull(),
  provider: text("provider").notNull(),
  modelRequested: text("model_requested").notNull(),
  modelPlanned: text("model_planned").notNull(),
  requestedAt: timestamp("requested_at", { withTimezone: true, precision: 3 }).notNull(),
  periodMonth: date("period_month").notNull(),
  tariffVersion: text("tariff_version").notNull(),
  band: text("band").notNull(),
  currency: text("currency").notNull(),
  inputRate: numeric("input_rate").notNull(),
  hitRate: numeric("hit_rate").notNull(),
  outputRate: numeric("output_rate").notNull(),
  multiplier: numeric("multiplier").notNull(),
  rejection: text("rejection"),
  usageId: uuid("usage_id")
});

export const llmUsageEvents = pgTable("llm_usage_events", {
  id: uuid("id").primaryKey(),
  // 审计流水 append-only：tenant FK 用 RESTRICT（与 migration 0001 一致；原 CASCADE 与 append-only 触发器矛盾）。
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
  chapterId: uuid("chapter_id").references(() => chapters.id, { onDelete: "set null" }),
  callId: text("call_id").notNull(),
  taskId: text("task_id").notNull(),
  taskKind: text("task_kind").notNull(),
  provider: text("provider").notNull(),
  modelRequested: text("model_requested").notNull(),
  modelUsed: text("model_used").notNull(),
  status: llmCallStatusEnum("status").notNull(),
  isByok: boolean("is_byok").notNull().default(false),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cacheHitTokens: integer("cache_hit_tokens").notNull().default(0),
  cacheCreationTokens: integer("cache_creation_tokens").notNull().default(0),
  costMicrounits: bigint("cost_microunits", { mode: "number" }).notNull().default(0),
  currency: currencyCodeEnum("currency").notNull().default("CNY"),
  traceId: text("trace_id").notNull(),
  errorCode: text("error_code"),
  periodMonth: date("period_month").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow()
});

export const quotaMonthlyBuckets = pgTable("quota_monthly_buckets", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "cascade" }),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
  scope: quotaScopeEnum("scope").notNull(),
  periodMonth: date("period_month").notNull(),
  inputTokensConsumed: integer("input_tokens_consumed").notNull().default(0),
  outputTokensConsumed: integer("output_tokens_consumed").notNull().default(0),
  cacheHitTokensConsumed: integer("cache_hit_tokens_consumed").notNull().default(0),
  cacheCreationTokensConsumed: integer("cache_creation_tokens_consumed").notNull().default(0),
  costConsumedMicrounits: bigint("cost_consumed_microunits", { mode: "number" }).notNull().default(0),
  currency: currencyCodeEnum("currency").notNull().default("CNY"),
  tokenLimitInput: integer("token_limit_input"),
  tokenLimitOutput: integer("token_limit_output"),
  costLimitMicrounits: bigint("cost_limit_microunits", { mode: "number" }),
  warnThresholdReached: boolean("warn_threshold_reached").notNull().default(false),
  hardLimitReached: boolean("hard_limit_reached").notNull().default(false),
  recomputedAt: timestamp("recomputed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const idempotencyKeys = pgTable("idempotency_keys", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "cascade" }),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  // operation_type 是 text + CHECK（非 PG 枚举，刻意可扩展）；取值集合一致性由测试守护。
  operationType: text("operation_type").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestHash: char("request_hash", { length: 64 }).notNull(),
  operationContext: jsonb("operation_context").$type<unknown>(),
  status: idempotencyStatusEnum("status").notNull(),
  responseStatus: integer("response_status"),
  responseBody: jsonb("response_body").$type<unknown>(),
  resourceType: text("resource_type"),
  resourceId: uuid("resource_id"),
  errorCode: text("error_code"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const cliGrants = pgTable("cli_grants", {
  periodKind: text("period_kind").notNull().default("legacy"),
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  projectId: uuid("project_id").notNull(),
  chapterId: uuid("chapter_id"),
  pairCode: text("pair_code").notNull(),
  pairSessionId: uuid("pair_session_id"),
  sessionDigest: text("session_digest").notNull(),
  basisId: uuid("basis_id").notNull(),
  question: text("question").notNull(),
  materials: jsonb("materials").notNull(),
  target: jsonb("target"),
  allowed: text("allowed").array().notNull(),
  directorChat: boolean("director_chat").notNull().default(false),
  historyMessageIds: uuid("history_message_ids").array().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  lastAuthorActivityAt: timestamp("last_author_activity_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  retiredAt: timestamp("retired_at", { withTimezone: true })
});

export const cliDirectorTurns = pgTable("cli_director_turns", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  projectId: uuid("project_id").notNull(),
  grantId: uuid("grant_id").notNull(),
  basisId: uuid("basis_id").notNull(),
  conversationId: uuid("conversation_id").notNull(),
  expectedRevision: integer("expected_revision").notNull(),
  clientMessageId: uuid("client_message_id").notNull(),
  question: text("question").notNull(),
  operationId: uuid("operation_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`),
  source: text("source").notNull().default("external_cli"),
  replyOperationId: uuid("reply_operation_id"),
  userMessageId: uuid("user_message_id"),
  assistantMessageId: uuid("assistant_message_id"),
  executor: text("executor"),
  answeredAt: timestamp("answered_at", { withTimezone: true })
});
export const cliCatalogGrants = pgTable("cli_catalog_grants", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  pairCode: text("pair_code").notNull(),
  pairSessionId: uuid("pair_session_id"),
  sessionDigest: text("session_digest").notNull(),
  projectIds: uuid("project_ids").array().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  lastAuthorActivityAt: timestamp("last_author_activity_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true })
});

export const cliContributions = pgTable("cli_contributions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  projectId: uuid("project_id").notNull(),
  grantId: uuid("grant_id").notNull(),
  basisId: uuid("basis_id").notNull(),
  operationId: uuid("operation_id").notNull(),
  kind: text("kind").notNull(),
  executor: text("executor"),
  body: text("body").notNull(),
  source: text("source").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`)
});
