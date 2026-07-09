/**
 * ChapterRepository 边界（§6.3）。状态迁移合法性不由 Repository 猜——service 调 transition 校验后再调本接口。
 * chapters 有 volume_id 列（volumes 表 M1 未建，列可空、暂无 FK）；rule_id 非 chapters 列
 * （rule↔chapter 经 rules.chapter_number 关联，不是 FK），故不在 Insert。
 */
import type { ChapterStatus } from "@narrative-maestro/shared";

import type { ChapterId, Page, PageQuery, ProjectId, TenantId, VolumeId } from "../context.ts";
import type { ChapterRecord } from "../domain/records.ts";

export type ChapterRecordPage = Page<ChapterRecord>;

export interface ChapterInsert {
  id: ChapterId;
  tenantId: TenantId;
  projectId: ProjectId;
  volumeId?: VolumeId | null; // 可空；M1 一般 null（volumes 表未建）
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

// L2 草稿保存（draft_revision 乐观锁）
export interface DraftSaveInput {
  chapterId: ChapterId;
  draftContentTemp: string;
  expectedDraftRevision: number;
  draftSessionId: string;
}
export interface DraftSaveResult {
  chapterId: ChapterId;
  draftRevision: number;
  draftUpdatedAt: Date;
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

// clearPublishedDraft（A.11 §6.3）：「无变化发布」收口用——草稿内容 == 当前已发布版本时无新版本可登记，
// 但草稿仍须清空、推进 draft_revision（否则前端 has_unpublished_draft 永真，见 chapter-publish-spec §4.2 step0 / D10）。
// 单条 UPDATE 校验 expectedDraftRevision（不匹配 → null → service 映射 chapter.draft_revision_conflict）；
// 只清 draft_content_temp + 自增 draft_revision，**不动主行 revision / git_ref**（与 publishGitRef 区分：后者推进主线）。
export interface ClearPublishedDraftInput {
  chapterId: ChapterId;
  expectedDraftRevision: number;
}

export interface ChapterRepository {
  listChapters(projectId: ProjectId, input: PageQuery): Promise<ChapterRecordPage>;
  findChapterById(chapterId: ChapterId): Promise<ChapterRecord | null>;
  insertChapter(input: ChapterInsert): Promise<ChapterRecord>;
  updateChapterStatus(input: ChapterStatusTransition): Promise<ChapterRecord | null>;
  saveDraft(input: DraftSaveInput): Promise<DraftSaveResult>;
  publishGitRef(input: ChapterPublishInput): Promise<ChapterRecord | null>;
  // 无变化发布收口（A.11 §6.3）：清草稿 + 推 draft_revision，不动主行；草稿锁不匹配返 null。
  clearPublishedDraft(input: ClearPublishedDraftInput): Promise<ChapterRecord | null>;
  // 回退（A.11-P5 §6.3）：仅主行 revision 锁，set git_ref + revision+1，不碰草稿列；revision 不匹配返 null。
  revertGitRef(input: ChapterRevertInput): Promise<ChapterRecord | null>;
}
