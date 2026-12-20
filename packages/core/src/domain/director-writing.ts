/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：记录主会话冻结的写作范围、实际材料版本和唯一候选引用。
 */

export type WritingAction = "draft" | "continue" | "rewrite";
export type WritingStatus = "queued" | "running" | "outcome_unknown" | "ready" | "failed" | "superseded";
export interface ChapterWorkspaceInput {
  readonly kind: "chapter";
  readonly chapterId: string;
  readonly chapterRevision: number;
  readonly baseGitRef: string | null;
  readonly draftRevision: number;
  readonly action: WritingAction | "auto" | "discuss";
  readonly scope: "book" | "chapter" | "selection";
  readonly selection?: Readonly<{ start: number; end: number }>;
}
export interface WritingBasis {
  readonly v: 1;
  readonly workspace: ChapterWorkspaceInput;
  readonly storyOrderRevision: number | null;
  readonly stage: "INSPIRATION" | "OUTLINE";
  readonly action: WritingAction | null;
  readonly versionId: string | null;
  readonly hasDraft: boolean;
  readonly plan: Readonly<{ id: string; revision: number; linkId: string }> | null;
  readonly outlines: readonly Readonly<{ id: string; revision: number }>[];
  readonly previous: readonly Readonly<{
    id: string;
    versionId: string;
    gitRef: string;
    decisionId: string;
  }>[];
  readonly reportId: string | null;
}
export interface WritingReference {
  readonly v: 1;
  readonly kind: "writing";
  readonly writingId: string;
}
export interface WritingPlan {
  readonly outline?: string;
  readonly chapterPlan?: string;
}
