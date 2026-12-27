/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义三类材料的准确原件、独立留稿及可见性查询契约。
 */

import type { Page, PageQuery, TenantContext } from "../context.ts";
import type { ChapterRecord, OutlineRecord, SourceRange } from "../domain/records.ts";
import type { PlanOriginal } from "./material-repository.ts";

export type MaterialKind = "manuscript" | "outline" | "chapter_plan";
export interface MaterialTarget {
  readonly projectId: string;
  readonly kind: MaterialKind;
  readonly materialId: string;
}
export type MaterialOriginal = Readonly<
  { id: string; projectId: string; revision: number } & (
    | ({
        kind: "manuscript";
        chapterRevision: number;
        versionId: string | null;
        content: string | null;
      } & Pick<ChapterRecord, "gitRef" | "draftSessionId" | "draftBaseChapterRevision" | "draftBaseGitRef">)
    | ({ kind: "outline" } & Pick<
        OutlineRecord,
        "parentId" | "nodeType" | "orderIndex" | "title" | "body" | "metadata"
      >)
    | ({ kind: "chapter_plan" } & PlanOriginal)
  )
>;
export interface MaterialCopy {
  readonly original: MaterialOriginal;
  readonly sourceRanges: readonly SourceRange[];
}
export type RetentionOperation = "manual" | "before_replace" | "before_discard";
export type StageOperation = "day_start" | "day_end" | "checkpoint";
export interface RetainInput extends MaterialCopy, TenantContext {
  readonly operation: RetentionOperation;
  readonly name: string | null;
  readonly traceId: string | null;
}
export interface MaterialEntry extends MaterialTarget {
  readonly id: string;
  readonly revision: number;
  readonly operation: RetentionOperation | StageOperation | "link";
  readonly chapterId: string | null;
  readonly chapterRevision: number | null;
  readonly snapshotId: string | null;
  readonly catalogRevision: number;
  readonly name: string | null;
  readonly createdAt: Date;
}
export type ReferencePurpose = "review" | "approval" | "import" | "dispute" | "unsynced";
export interface MaterialReference extends MaterialTarget {
  readonly snapshotId: string;
  readonly purpose: ReferencePurpose;
  readonly referenceId: string;
}
export interface PrunedHistory {
  readonly points: number;
  readonly snapshots: number;
}
export interface MaterialHistoryRepository {
  protectSnapshot(reference: MaterialReference): Promise<boolean>;
  releaseSnapshot(reference: MaterialReference): Promise<boolean>;
  readReference(reference: MaterialReference): Promise<MaterialCopy | null>;
  pruneHistory(target: MaterialTarget): Promise<PrunedHistory>;
  recordEdit(ctx: TenantContext, before: MaterialCopy | null, after: MaterialCopy): Promise<void>;
  retain(input: RetainInput): Promise<MaterialEntry>;
  listHistory(target: MaterialTarget, query: PageQuery): Promise<Page<MaterialEntry>>;
  findEntry(target: MaterialTarget, id: string): Promise<MaterialEntry | null>;
  readSnapshot(target: MaterialTarget, snapshotId: string): Promise<MaterialCopy | null>;
}
