/**
 * ChapterRepository 边界（§6.3）。状态迁移合法性不由 Repository 猜——service 调 transition 校验后再调本接口。
 * M1 chapters 表无 volume_id / rule_id 列（见 commands.ts 缺口说明），故 ChapterInsert 不含它们。
 */
import type { ChapterStatus } from "@narrative-maestro/shared";

import type { ChapterId, Page, PageQuery, ProjectId, TenantId } from "../context.ts";
import type { ChapterRecord } from "../domain/records.ts";

export type ChapterRecordPage = Page<ChapterRecord>;

export interface ChapterInsert {
  id: ChapterId;
  tenantId: TenantId;
  projectId: ProjectId;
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

// publish：更新 git_ref + 主 revision（乐观锁）
export interface ChapterPublishInput {
  chapterId: ChapterId;
  gitRef: string;
  expectedRevision: number;
  newRevision: number;
}

export interface ChapterRepository {
  listChapters(projectId: ProjectId, input: PageQuery): Promise<ChapterRecordPage>;
  findChapterById(chapterId: ChapterId): Promise<ChapterRecord | null>;
  insertChapter(input: ChapterInsert): Promise<ChapterRecord>;
  updateChapterStatus(input: ChapterStatusTransition): Promise<ChapterRecord | null>;
  saveDraft(input: DraftSaveInput): Promise<DraftSaveResult>;
  publishGitRef(input: ChapterPublishInput): Promise<ChapterRecord | null>;
}
