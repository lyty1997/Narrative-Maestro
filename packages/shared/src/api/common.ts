/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义API 通用分页与基础字段的共享 wire schema、DTO 与输入边界。
 */

/**
 * M1 共享通用类型（wire 形状真相源）。
 *
 * 单源原则（DoD）：所有枚举/标量以 zod schema 为运行时真相源，TS 类型一律 `z.infer` 派生，
 * 禁止手抄一份平行的 `type`。前端 fetch 出入站、后端 API 入站都引用这里的 schema。
 *
 * 对齐真相源：`docs/backend/api/m1-api-contract.md §8.1` + `§1.5.1`（字段约束）。
 */
import { z } from "zod";

// ── 标量 ──────────────────────────────────────────────────────────────────
// UUIDv7：M1 不在 API 层强校验 v7 位型（§1.5.1），只校验 UUID 格式；服务端统一用 createUuidV7() 生成。
// zod v4 迁移：v4 的 z.uuid() 会按 RFC 9562 校验 version/variant 位（比「只校验格式」更严，会拒绝
// 非 RFC 变体的 UUID 字面）；这里要保持 v3 .uuid() 的宽松语义（任意 8-4-4-4-12 十六进制），故用 z.guid()。
export const UuidSchema = z.guid();
export type UUIDv7 = z.infer<typeof UuidSchema>;

// ISODate：ISO 8601 时间字符串（校验 datetime 格式，允许 Z 或 ±HH:MM 偏移），最大 40 字符（§1.5.1）。服务端权威时间由后端生成 UTC。
export const IsoDateSchema = z.iso.datetime({ offset: true }).max(40);
export type ISODate = z.infer<typeof IsoDateSchema>;

// ── 枚举（zod 单源）──────────────────────────────────────────────────────────
export const ProjectStatusSchema = z.enum([
  "INSPIRATION",
  "OUTLINE",
  "RULES",
  "KNOWLEDGE_GRAPH",
  "WRITING",
  "COMPLETED",
  "ONBOARDING",
  "IMPORT_ANALYSIS"
]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const ChapterStatusSchema = z.enum([
  "BACKLOG",
  "DRAFTING",
  "REVIEWING",
  "USER_REVIEW",
  "APPROVED",
  "REVISING",
  "BLOCKED"
]);
export type ChapterStatus = z.infer<typeof ChapterStatusSchema>;

// DraftSubstate：DRAFTING 内部子状态，null 表示非流式态（§8.1）。
export const DraftSubstateSchema = z.enum(["streaming", "paused", "done"]).nullable();
export type DraftSubstate = z.infer<typeof DraftSubstateSchema>;

export const GuidanceLevelSchema = z.enum(["guided", "balanced", "autonomous"]);
export type GuidanceLevel = z.infer<typeof GuidanceLevelSchema>;

export const TemplateIdSchema = z.enum([
  "xuanhuan",
  "xianxia",
  "urban",
  "historical_transmigration",
  "modern_romance"
]);
export type TemplateId = z.infer<typeof TemplateIdSchema>;

export const CurrencyCodeSchema = z.enum(["CNY"]);
export type CurrencyCode = z.infer<typeof CurrencyCodeSchema>;

// ── OperationType：传输无关业务操作标识（F9）──────────────────────────────────
// 替代旧 method + route_scope，是幂等唯一作用域与 request_hash 的权威来源。
// 详见 `repository-and-transaction-contract.md §7.1 / §8` + `m1-api-contract.md §1.3b`。
export const OperationTypeSchema = z.enum([
  "project.create",
  "project.update",
  "project.delete",
  "chapter.create",
  "chapter.draft.save",
  "chapter.publish",
  "chapter.revert",
  "chapter.generate",
  "chapter.review",
  "chapter.review.decision.create",
  "director.message.create",
  "project.stage.advance",
  "outline.update",
  "rule.create"
]);
export type OperationType = z.infer<typeof OperationTypeSchema>;

// ── TaskKind：Layer C 任务边界标识（LLM 计费 / EventStore actor / 熔断器作用域同此粒度）──────
// 真相源 `docs/backend/services/context-orchestrator-spec.md §3.1`。
// 形状是「6 个固定值 + extension_<slug> 模板字面量」的联合——后者无法用 z.enum 穷举，
// 故拆成 z.union([固定 enum, z.custom 校验扩展前缀])，z.infer 出来正好等于 spec 的联合类型：
//   'writer_chapter_draft' | ... | 'import_analysis' | `extension_${string}`
// 扩展槽 Phase 1 唯一实例是 'extension_stylist'（post_draft 扩展点）。
export const FIXED_TASK_KINDS = [
  "writer_chapter_draft", // Writer 章节生成
  "chapter_review", // Reviewer 章节审核（内部含 textual + structural 两轮装配，对外是一个任务）
  "director_inspiration", // Director 主线程 INSPIRATION 引导（每个安全用户意图一个任务）
  "director_side_query", // Director 隔离旁路线程的只读检索问答（执行由 #137 交付）
  "director_translate", // Director 审核报告归纳转译
  "director_verify", // Director 独立核验
  "graphbuilder_extract", // GraphBuilder 抽取 pending 增量
  "import_analysis" // 导入分析
] as const;

// 扩展任务前缀正则：extension_ 后跟小写 slug（字母开头，字母/数字/下划线）。
const EXTENSION_TASK_KIND_RE = /^extension_[a-z][a-z0-9_]*$/;

export const TaskKindSchema = z.union([
  z.enum(FIXED_TASK_KINDS),
  // z.custom<T>：运行时跑校验函数，类型侧固定为 T（模板字面量），不参与穷举。
  z.custom<`extension_${string}`>(
    (value) => typeof value === "string" && EXTENSION_TASK_KIND_RE.test(value),
    { message: "task_kind 非法：扩展任务须形如 extension_<slug>（小写 slug）" }
  )
]);
export type TaskKind = z.infer<typeof TaskKindSchema>;

// ── 状态机转移表（机器可读真相源；架构层 PlantUML 见 architecture.md §5.1/§5.4）──────
// `transitionTo()` 校验器与 `*.invalid_transition` 错误码以本表为唯一数据源。
// 用 `satisfies` 强制：① 覆盖全部状态键（漏一个编译失败）② 取值都是合法状态。
export const ALLOWED_PROJECT_TRANSITIONS = {
  INSPIRATION: ["OUTLINE"],
  ONBOARDING: ["IMPORT_ANALYSIS"],
  IMPORT_ANALYSIS: ["INSPIRATION", "OUTLINE", "RULES", "KNOWLEDGE_GRAPH", "WRITING"],
  OUTLINE: ["RULES"],
  RULES: ["KNOWLEDGE_GRAPH"],
  KNOWLEDGE_GRAPH: ["WRITING"],
  WRITING: ["COMPLETED"],
  COMPLETED: [] // 终态
} as const satisfies Record<ProjectStatus, readonly ProjectStatus[]>;

// 项目初始态：常规新项目 INSPIRATION；导入项目 ONBOARDING（§8.1）。
export const PROJECT_INITIAL_STATES = [
  "INSPIRATION",
  "ONBOARDING"
] as const satisfies readonly ProjectStatus[];

export const ALLOWED_CHAPTER_TRANSITIONS = {
  BACKLOG: ["DRAFTING"],
  DRAFTING: ["BACKLOG", "REVIEWING"],
  REVIEWING: ["USER_REVIEW"],
  USER_REVIEW: ["APPROVED", "REVISING", "BLOCKED", "REVIEWING"],
  APPROVED: ["REVIEWING"], // 仅编辑器 toggle 开启时；否则视为终态
  REVISING: ["DRAFTING"],
  BLOCKED: ["BACKLOG"]
} as const satisfies Record<ChapterStatus, readonly ChapterStatus[]>;

// 章节新建初始态（§8.1）。
export const CHAPTER_INITIAL_STATE = "BACKLOG" as const satisfies ChapterStatus;
