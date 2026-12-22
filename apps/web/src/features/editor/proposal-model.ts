/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把候选和采纳原件绑定到本次可见原章与编辑代次，手改后只保留对照。
 */

import type {
  ChapterWorkbenchResource,
  CliExecutor,
  LastAdoption,
  SavedMaterialResource,
  TextRange,
  WritingResource
} from "@narrative-maestro/shared";
import type { LocalBasis } from "./draft-record.ts";
import { sameBasis, sameEditorDraft } from "./startup.ts";
import type { ActiveDraftState } from "./sync-state.ts";
import { spliceSelection, whole } from "./proposal-selection.ts";

export interface Candidate {
  readonly ref: { readonly writing_id: string } | { readonly cli_contribution_id: string };
  readonly executor?: CliExecutor;
  readonly chapterId: string;
  readonly basis: LocalBasis;
  readonly text: string;
  readonly applicable: boolean;
  readonly mode: "draft" | "continue" | "rewrite";
  readonly target?: TextRange;
}
export function asCandidate(writing: WritingResource): Candidate | null {
  if (writing.usage_mode === "none") return null;
  const { workspace } = writing.basis;
  const { chapter_revision, draft_revision, base_git_ref } = workspace;
  return {
    ref: { writing_id: writing.writing_id },
    chapterId: writing.chapter_id,
    basis: { chapter_revision, draft_revision, base_git_ref },
    applicable: writing.usage_mode === "apply",
    mode: writing.action,
    text: writing.text,
    // 续写只在章末插入。委托时选中的文字用于取材，不能把它当成替换范围。
    ...(writing.action !== "continue" && workspace.selection ? { target: workspace.selection } : {})
  };
}

export function synced(state: ActiveDraftState): boolean {
  const { draft, published } = state.snapshot;
  return (
    state.kind === "ready" &&
    !state.conflict &&
    !state.dirty &&
    !!state.edit &&
    state.edit.content === (draft.draft_content_temp ?? published ?? "")
  );
}
export function applies(state: ActiveDraftState, candidate: Candidate): boolean {
  return (
    candidate.applicable &&
    synced(state) &&
    candidate.chapterId === state.snapshot.scope.chapterId &&
    sameBasis(candidate.basis, state.snapshot.baseline)
  );
}
export interface Comparison {
  readonly state: ActiveDraftState;
  readonly candidate: Candidate;
  readonly action: "replace" | "insert";
  readonly target: TextRange;
  readonly source: TextRange;
  readonly content: string;
}

export function compareCandidate(
  state: ActiveDraftState,
  candidate: Candidate,
  source: TextRange,
  target: TextRange
): Comparison | null {
  if (!applies(state, candidate) || !state.edit) return null;
  const text = state.edit.content;
  const inserted = target.start === target.end;
  if (candidate.mode === "continue" && (!inserted || target.start !== whole(text).end)) return null;
  const fixed = candidate.target;
  if (fixed && (inserted || fixed.start !== target.start || fixed.end !== target.end)) return null;
  const content = spliceSelection(text, candidate.text, source, target);
  if (content === null) return null;
  return Object.freeze({
    state,
    candidate,
    content,
    source: Object.freeze({ ...source }),
    target: Object.freeze({ ...target }),
    action: inserted && (!!text || candidate.mode === "continue") ? "insert" : "replace"
  });
}

export interface Original {
  readonly last: LastAdoption;
  readonly chapterId: string;
  readonly content: string;
  readonly origin: "draft" | "published" | "blank";
  readonly current: ChapterWorkbenchResource;
}
export function readOriginal(current: ChapterWorkbenchResource, item: SavedMaterialResource): Original {
  const last = current.last_adoption;
  const row = item.original;
  if (
    item.id !== last?.before_version_id ||
    item.operation !== "before_replace" ||
    item.kind !== "manuscript" ||
    !("chapter_id" in row) ||
    current.chapter_id !== row.chapter_id ||
    last.chapter_revision !== row.chapter_revision ||
    last.draft_revision !== row.draft_revision + 1 ||
    (row.content === null && (row.has_unpublished_draft || row.git_ref !== null)) ||
    (row.has_unpublished_draft &&
      (row.draft_base_chapter_revision !== row.chapter_revision || row.draft_base_git_ref !== row.git_ref)) ||
    (row.chapter_revision === current.chapter_revision &&
      (row.git_ref !== current.git_ref || row.version_id !== current.current_version_id))
  )
    throw new Error("采纳与原稿不一致");
  return {
    last,
    current,
    chapterId: row.chapter_id,
    content: row.content ?? "",
    origin: row.has_unpublished_draft ? "draft" : row.git_ref !== null ? "published" : "blank"
  };
}

export function canUndo(state: ActiveDraftState, original: Original): boolean {
  const { snapshot } = state;
  const { last, current, origin, content } = original;
  const { draft, scope, baseline } = snapshot;
  return (
    synced(state) &&
    draft.has_unpublished_draft &&
    original.chapterId === scope.chapterId &&
    current.project_id === scope.projectId &&
    last.chapter_revision === baseline.chapter_revision &&
    last.draft_revision === baseline.draft_revision &&
    current.chapter_revision === baseline.chapter_revision &&
    current.git_ref === baseline.base_git_ref &&
    sameEditorDraft(draft, current.draft) &&
    (origin === "draft" || content === (snapshot.published ?? ""))
  );
}
