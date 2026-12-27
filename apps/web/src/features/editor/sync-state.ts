/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：保存不可变输入代次、冲突期间的读取和已确认的云端写入，分开判定本地保护与发布资格。
 */

import type { LocalBasis, LocalCopies } from "./draft-record.ts";
import type { LocalFailure } from "./local-drafts.ts";
import { sameBasis, type EditorSnapshot, type EditorStartup, type WritableStartup } from "./startup.ts";
import type { DraftWrite } from "./draft-transport.ts";

export type ConflictStart = Extract<EditorStartup, { kind: "conflict" }>;
export type DraftSource =
  | Exclude<WritableStartup["source"], "blank">
  | "original_l2"
  | "original_l3"
  | "stored"
  | `older_${"l2" | "l3"}_${number}`;

export interface DraftEdit {
  readonly content: string;
  readonly generation: number;
}

export interface DraftConflict {
  readonly reason: ConflictStart["reason"] | "competition";
  readonly original: EditorSnapshot;
  readonly previous: readonly EditorSnapshot[];
  readonly current: EditorSnapshot;
  readonly work: Readonly<{ content: string; basis: LocalBasis }> | null;
}

/** 只在本次冲突期间保留已看到的服务端版本。中途选中的原稿不随同名入口换稿。 */
export function renewedConflict(first: DraftConflict, current: EditorSnapshot): DraftConflict {
  const seen = first.current;
  const previous =
    sameBasis(seen.baseline, first.original.baseline) || sameBasis(seen.baseline, current.baseline)
      ? first.previous
      : Object.freeze([...first.previous, seen]);
  return Object.freeze({ ...first, reason: "competition", current, previous });
}

export function acceptedLocal(conflict: DraftConflict, next: ConflictStart): DraftConflict {
  const fresh = startupConflict(next);
  // 本机稿已由作者放弃，比较中只保留服务端各版。
  const withoutWork = (snapshot: EditorSnapshot): EditorSnapshot =>
    Object.freeze({ ...snapshot, local: next.snapshot.local, localIssue: next.snapshot.localIssue });
  return Object.freeze({
    ...fresh,
    original: withoutWork(conflict.original),
    previous: Object.freeze(conflict.previous.map(withoutWork))
  });
}

export function startupConflict(start: ConflictStart): DraftConflict {
  const working = start.snapshot.local?.working;
  return Object.freeze({
    reason: start.reason,
    original: start.snapshot,
    previous: Object.freeze([]),
    current: start.snapshot,
    work: working ? Object.freeze({ content: working.content, basis: working }) : null
  });
}

/** 只有本次写入的确切响应和重读均通过，才向保存版本命令交付凭据。 */
export interface SavedDraft {
  readonly edit: DraftEdit;
  readonly snapshot: EditorSnapshot;
  readonly write: DraftWrite;
  readonly synced: LocalCopies | null;
}

export interface ActiveDraftState {
  readonly kind: "ready" | "saving" | "conflict" | "unknown" | "failed" | "checking";
  readonly dirty: boolean;
  readonly edit: DraftEdit | null;
  readonly snapshot: EditorSnapshot;
  readonly conflict: DraftConflict | null;
  readonly localFailure: LocalFailure["reason"] | null;
  readonly error: unknown;
}

export type SyncState = ActiveDraftState | { readonly kind: "stopped"; readonly uncertain: boolean };

export function savedExactly(write: DraftWrite, seen: EditorSnapshot, snapshot: EditorSnapshot): boolean {
  const { body } = write;
  const { draft, baseline } = snapshot;
  return (
    seen.status === snapshot.status &&
    seen.draftSubstate === snapshot.draftSubstate &&
    seen.published === snapshot.published &&
    draft.has_unpublished_draft &&
    baseline.draft_revision === body.draft_revision + 1 &&
    baseline.chapter_revision === body.chapter_revision &&
    baseline.base_git_ref === body.base_git_ref &&
    draft.draft_base_chapter_revision === body.chapter_revision &&
    draft.draft_base_git_ref === body.base_git_ref &&
    draft.draft_session_id === body.draft_session_id &&
    draft.draft_content_temp === body.draft_content_temp
  );
}
