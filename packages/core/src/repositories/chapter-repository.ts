/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义章节仓储接口与数据访问契约。
 */

/**
 * ChapterRepository 边界（§6.3）。状态迁移合法性不由 Repository 猜——service 调 transition 校验后再调本接口。
 * chapters.volume_id 是真实卷 UUID（NOT NULL + 同 tenant/project 复合 FK）；rule_id 非 chapters 列
 * （rule↔chapter 经 rules.chapter_number 关联，不是 FK），故不在 Insert。
 */
import type { ChapterStatus, DraftSubstate } from "@narrative-maestro/shared";

import type { ChapterId, Page, PageQuery, ProjectId, TenantId, VolumeId } from "../context.ts";
import type { SaveDraftCommand } from "../domain/commands.ts";
import type { ChapterRecord, SourceRange } from "../domain/records.ts";

export type ChapterRecordPage = Page<ChapterRecord>;

export interface ChapterListQuery extends PageQuery {
  status?: ChapterStatus;
  volumeId?: VolumeId;
}

export interface ChapterInsert {
  id: ChapterId;
  tenantId: TenantId;
  projectId: ProjectId;
  volumeId: VolumeId;
  chapterNumber: number;
  title: string;
}

// 状态迁移：service 先用 ALLOWED_CHAPTER_TRANSITIONS 校验，再带 expectedRevision 乐观锁更新。
export interface ChapterStatusTransition {
  chapterId: ChapterId;
  fromStatus: ChapterStatus;
  toStatus: ChapterStatus;
  expectedRevision: number;
}

// 服务与仓储必须沿用同次作者意图和同一组预期值。
export type DraftSaveInput = SaveDraftCommand & { readonly draftSources?: readonly SourceRange[] | null };
export interface DraftDiscardInput {
  chapterId: ChapterId;
  expectedDraftRevision: number;
}
export interface DraftSaveResult {
  chapterId: ChapterId;
  draftRevision: number;
  draftUpdatedAt: Date;
  draftBaseChapterRevision: number;
  draftBaseGitRef: string | null;
}

// publish：在同一条 UPDATE 内原子校验三把锁 + 清草稿（§6.3）；service 从 PublishChapterCommand 映射各 expected*。
// 主行 revision 由本方法内部自增（revision+1，与 updateChapterStatus 一致），不外露 newRevision——
// 版本号是乐观锁 / EventStore before-after 证据链来源，caller 传入易跳号 / 回写同版本 / 污染证据链。
export interface ChapterPublishInput {
  chapterId: ChapterId;
  gitRef: string; // 新发布的 commit SHA
  expectedRevision: number; // 主行乐观锁，不匹配 → chapter.revision_conflict
  expectedDraftRevision: number; // 草稿锁，不匹配 → chapter.draft_revision_conflict
  expectedBaseGitRef: string | null; // 当前 git_ref 须等于 base，不匹配 → chapter.git_ref_conflict
}

// revert：把目标历史版本正文作为**新前向 commit** 重提后推进主行（§6.3 / chapter-publish-spec §6）。
// 同一条 UPDATE 内**只校验主行 expectedRevision**（不匹配 → null → service 映射 chapter.revision_conflict），
// 成功时 set git_ref = 新SHA + 内部自增 revision；**绝不触碰 draft_content_temp / draft_revision**——
// revert 操作的是「已发布正文线」，与用户未发布草稿正交，故不丢草稿、不外露 draft_revision_conflict / git_ref_conflict
// （与 publishGitRef 的三锁 + 清草稿严格区分；错误面与 m1-api-contract §7.5 revert 矩阵一致）。
export interface ChapterRevertInput {
  chapterId: ChapterId;
  gitRef: string; // revert 产生的新 commit SHA
  expectedRevision: number; // 主行乐观锁，不匹配 → chapter.revision_conflict
}

// 无变化 publish 的最终线性化点：同一条 UPDATE 重验三锁后才清草稿；不推进主 revision/git_ref。
export interface ClearPublishedDraftIfCurrentInput {
  chapterId: ChapterId;
  expectedRevision: number;
  expectedDraftRevision: number;
  expectedBaseGitRef: string | null;
}

// 无变化 revert 的最终线性化点：持行锁校验主 revision，不修改任何字段。
export interface LockChapterRevisionInput {
  chapterId: ChapterId;
  expectedRevision: number;
}

/** 章节主状态 + draft 子状态的单行 CAS；expectedGitRef 同时阻止基于旧正文快照的迟到迁移。 */
export interface ChapterStateTransition {
  chapterId: ChapterId;
  fromStatus: ChapterStatus;
  fromDraftSubstate: DraftSubstate;
  toStatus: ChapterStatus;
  toDraftSubstate: DraftSubstate;
  expectedRevision: number;
  expectedGitRef: string | null;
  gitRef?: string;
}

export interface ChapterRepository {
  listChapters(projectId: ProjectId, input: ChapterListQuery): Promise<ChapterRecordPage>;
  findChapterById(chapterId: ChapterId): Promise<ChapterRecord | null>;
  findRecentPublishedBefore(input: {
    projectId: ProjectId;
    volumeId: VolumeId;
    chapterNumber: number;
    limit: number;
  }): Promise<readonly ChapterRecord[]>;
  insertChapter(input: ChapterInsert): Promise<ChapterRecord>;
  updateChapterStatus(input: ChapterStatusTransition): Promise<ChapterRecord | null>;
  // 用户审核决策的线性化点：无 revision 条件锁住 active 行，service 在锁内按固定优先级校验 revision / status / report。
  lockChapterForReviewDecision(chapterId: ChapterId): Promise<ChapterRecord | null>;
  // L2 草稿状态门禁线性化点：无 revision 条件锁 active 行，service 在锁内检查可编辑状态后再保存或丢弃。
  lockChapterForDraftWrite(chapterId: ChapterId): Promise<ChapterRecord | null>;
  saveDraft(input: DraftSaveInput): Promise<DraftSaveResult>;
  discardDraftIfCurrent(input: DraftDiscardInput): Promise<ChapterRecord | null>;
  publishGitRef(input: ChapterPublishInput): Promise<ChapterRecord | null>;
  // 无变化发布收口（#74）：三锁原子匹配才清草稿 + 推 draft_revision；任一失配返 null。
  clearPublishedDraftIfCurrent(input: ClearPublishedDraftIfCurrentInput): Promise<ChapterRecord | null>;
  // 无变化 revert（#74）：SELECT FOR UPDATE 校验主 revision；匹配返回持锁现状，不匹配返 null。
  lockChapterRevision(input: LockChapterRevisionInput): Promise<ChapterRecord | null>;
  // 回退（A.11-P5 §6.3）：仅主行 revision 锁，set git_ref + revision+1，不碰草稿列；revision 不匹配返 null。
  revertGitRef(input: ChapterRevertInput): Promise<ChapterRecord | null>;
  transitionChapterState(input: ChapterStateTransition): Promise<ChapterRecord | null>;
}
