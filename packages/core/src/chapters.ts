import type {
  ChapterId,
  ChapterStatus,
  DraftSubstate,
  ProjectId,
  TenantContext,
  TenantId
} from "./types.ts";

export interface ChapterRecord {
  readonly id: ChapterId;
  readonly tenantId: TenantId;
  readonly projectId: ProjectId;
  readonly chapterNumber: number;
  readonly title: string;
  readonly status: ChapterStatus;
  readonly draftSubstate: DraftSubstate;
  readonly draftContentTemp: string | null;
  readonly revision: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ChapterCreateInput {
  readonly projectId: ProjectId;
  readonly chapterNumber: number;
  readonly title: string;
}

export interface ChapterRepository {
  createChapter(ctx: TenantContext, input: ChapterCreateInput): ChapterRecord;
  getChapter(ctx: TenantContext, id: ChapterId): ChapterRecord | null;
  listChapters(ctx: TenantContext, projectId: ProjectId): ReadonlyArray<ChapterRecord>;
}
