/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义领域命令及其领域类型约束。
 */

/**
 * Domain command（service 写入口的 domain 入参；wire DTO 由 apps/api 边界映射成这些）。
 * 对齐 `docs/backend/data/repository-and-transaction-contract.md §8`。
 *
 * CreateChapterCommand.volumeId 的 null/缺省只表示“解析项目真实默认卷”，持久化边界始终写非空真实 UUID；
 * ruleId 是 service 入参（校验同 tenant/project/chapter/volume，对应 rule.not_found），故进 command，但不存入
 * chapters 行（rule↔chapter 经 rules.chapter_number 关联，非 chapters 列）。
 */
import type { ChapterWorkspaceInput } from "./director-writing.ts";
import type { GuidanceLevel, ReviewDecision, TemplateId, UUIDv7 } from "@narrative-maestro/shared";

import type {
  ChapterId,
  ConversationMessageId,
  OutlineId,
  ProjectId,
  ReviewReportId,
  RuleId,
  VolumeId
} from "../context.ts";

export interface CreateProjectCommand {
  title: string;
  templateId: TemplateId;
  guidanceLevel: GuidanceLevel;
  autoAdvance: boolean;
  monthlyCostLimitMicrounits?: number;
}

// PATCH /projects/{id}：字段级更新，全部可选；只带的字段才更新（语义对齐 m1-api-contract §7.2）。
// 与 ProjectRepository.ProjectMetadataPatch 当前同形（service 直接透传），但分层独立——
// command 是 service 入参契约，repo patch 是仓入参，二者将来可独立演进。
export interface PatchProjectCommand {
  title?: string;
  guidanceLevel?: GuidanceLevel;
  autoAdvance?: boolean;
  monthlyCostLimitMicrounits?: number;
  modelPreferences?: Readonly<Record<string, unknown>>;
  styleConfig?: Readonly<Record<string, unknown>>;
}

export interface CreateChapterCommand {
  projectId: ProjectId;
  volumeId?: VolumeId | null;
  // ruleId：创建时关联的写作规则。service 校验其存在且属当前 tenant，否则 chapter rule.not_found（m1-api-contract §8.4）。
  // 不存入 chapters 行（rule↔chapter 经 rules.chapter_number 关联），但作为 service 入参必须进 command。
  ruleId?: RuleId | null;
  chapterNumber: number;
  title: string;
}

export interface CreateRuleCommand {
  projectId: ProjectId;
  // null / 缺省只存在于命令边界，service 必须解析成项目真实默认卷后再落库。
  volumeId?: VolumeId | null;
  chapterNumber: number;
  detailedOutline: string;
  writingConstraints: Readonly<Record<string, unknown>>;
  hookDesign: Readonly<Record<string, unknown>>;
}

export interface CreateOutlineCommand {
  projectId: ProjectId;
  parentId: OutlineId | null;
  nodeType: string;
  title: string;
  body: string;
  orderIndex?: number;
  metadata: Readonly<Record<string, unknown>>;
}

export interface PatchOutlineCommand {
  outlineId: OutlineId;
  revision: number;
  title?: string;
  body?: string;
  metadata?: Readonly<Record<string, unknown>>;
  orderIndex?: number;
}

export interface DeleteOutlineCommand {
  outlineId: OutlineId;
  revision: number;
}

export interface PatchRuleCommand {
  ruleId: RuleId;
  chapterId?: ChapterId;
  revision: number;
  detailedOutline?: string;
  writingConstraints?: Readonly<Record<string, unknown>>;
  hookDesign?: Readonly<Record<string, unknown>>;
}

export interface PublishChapterCommand {
  chapterId: ChapterId;
  chapterRevision: number;
  draftRevision: number;
  baseGitRef: string | null;
  commitMessage: string;
  submitForReview: boolean;
  reviewRuleId?: RuleId;
  reviewRuleRevision?: number;
}

// 回退命令（A.11-P5 / chapter-publish-spec §6）：把 targetSha 历史版本正文作为**新前向 commit** 重提（非 git reset）。
// 与 publish 不同——revert 操作「已发布正文线」，与用户未发布草稿正交：
//   ① 只带主行乐观锁 chapterRevision（不匹配 → chapter.revision_conflict），**无** draftRevision / baseGitRef；
//   ② 故错误面只暴露 chapter.revision_conflict（+ not_found / gitea.version_not_found / gitea.unavailable），
//      不外露 draft_revision_conflict / git_ref_conflict（与 m1-api-contract §7.5 revert 矩阵严格一致）。
// 当前 git_ref 由 service 内部读取作 chapter.reverted 事件 from_git_ref 留痕，不作客户端可传的乐观锁。
export interface RevertChapterCommand {
  chapterId: ChapterId;
  chapterRevision: number;
  targetSha: string; // 被恢复的历史 commit SHA（其正文将作为新 commit 重提）
  commitMessage: string;
  submitForReview: boolean;
  reviewRuleId?: RuleId;
  reviewRuleRevision?: number;
}

// L2 草稿保存命令（#19 / m1-api-contract §7.5 PATCH /draft）：把作者编辑中的临时正文写入 draft_content_temp，
// 校验草稿、主版本、Git 引用和草稿来源，仅推进 draftRevision。非幂等写（无 Idempotency-Key），走 withTenantTransaction。
// 状态门禁在 service 层强制：仅 status ∈ {USER_REVIEW, APPROVED} 允许，其余 → chapter.edit_not_allowed。
// 注：wire 层 client_updated_at 是客户端「本地最后修改时刻」提示，M1 服务端不消费（时间不参与并发校验，
// 且落库 draft_autosaved 事件已延后）——故不进 command，仅在路由处按 schema 校验其存在，不向下透传。
export interface SaveDraftCommand {
  chapterId: ChapterId;
  draftContentTemp: string;
  expectedRevision: number;
  expectedBaseGitRef: string | null;
  expectedDraftRevision: number;
  adoptCurrentBase?: true;
  draftSessionId: string;
}

// 客户端只声明预期版本，审计会话由服务端在持锁后读取。
export interface DiscardDraftCommand {
  chapterId: ChapterId;
  expectedDraftRevision: number;
  // 撤销无工作稿的采纳才需恢复当时的正式版（也可能尚无版本）。
  originalBase?: Pick<SaveDraftCommand, "expectedRevision" | "expectedBaseGitRef">;
}

/** Writer M1 生成命令；Rule 身份与显式 revision 都进入 request hash。 */
export interface GenerateChapterCommand {
  chapterId: ChapterId;
  chapterRevision: number;
  ruleId: RuleId;
  ruleRevision: number;
  // null 是 wire 缺省的规范化值，避免省略 / null 对同一业务意图算出不同 hash。
  modelOverride: string | null;
}

/** Reviewer M1 textual 审核命令；revision 与 gitRef 共同冻结实际被审核的正文快照。 */
export interface ReviewChapterCommand {
  autoReviewRequestId: UUIDv7;
  chapterId: ChapterId;
  chapterRevision: number;
  gitRef: string;
  round: "textual";
}

/** 用户基于当前最新审核报告作出的独立章节终态决策。 */
export interface CreateChapterReviewDecisionCommand {
  chapterId: ChapterId;
  chapterRevision: number;
  reviewReportId: ReviewReportId;
  decision: ReviewDecision;
  reason?: string;
}

/** Director 主线程的一次安全用户意图；responseMode 保留字面量以进入 request hash。 */
export interface CreateDirectorMessageCommand {
  readonly workspace?: ChapterWorkspaceInput;
  projectId: ProjectId;
  clientMessageId: ConversationMessageId;
  content: string;
  responseMode: "sync";
}

/** M1 唯一开放的显式项目阶段推进命令。 */
export interface AdvanceProjectStageCommand {
  projectId: ProjectId;
  fromStatus: "INSPIRATION";
  toStatus: "OUTLINE";
  userDecisionId: string;
}
