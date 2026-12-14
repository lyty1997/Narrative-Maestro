/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验发布后清稿、正式版和审核进度，只给仍匹配的版本发放本机备份依据。
 */

import type { ChapterResource, ChapterVersionResource } from "@narrative-maestro/shared";
import { UncommittedQueryError } from "../../api/query-cache.ts";
import { draftBaseStatus } from "../chapters/draft-read.ts";
import { type VersionRead, matchesVersionState } from "../versions/refresh-version.ts";
import type { LocalBasis } from "./draft-record.ts";
import type { PublishOperation } from "./publish-api.ts";
import { consistentEditorRead, sameBasis } from "./startup.ts";
import type { SavedDraft } from "./sync-state.ts";

export interface PublishReceipt {
  readonly operation: PublishOperation;
  readonly version: Readonly<ChapterVersionResource>;
}

export interface Publication {
  readonly status: ChapterResource["status"];
  readonly revision: number;
  readonly sha: string;
  readonly reused: boolean;
  readonly basis: LocalBasis | null;
}

export function verifyPublication(
  saved: SavedDraft,
  receipt: PublishReceipt,
  read: VersionRead
): Publication {
  const { operation, version } = receipt;
  const { body } = operation;
  const { chapter, content, draft } = read;
  const { scope } = saved.snapshot;
  const reused = version.sha === body.base_git_ref;
  const cleared = body.draft_revision + 1;
  // 同版不增加正式版次数，送审单独推进一次。轮询可能已交付新报告甚至作者决定。
  // 仅仍为本次正文且草稿恰好清至下一版时可替换备份。后来的修改留给新编辑期处理。
  if (
    !read.current() ||
    !sameBasis(saved.snapshot.baseline, body) ||
    operation.chapterId !== scope.chapterId ||
    operation.projectId !== scope.projectId ||
    operation.authorId !== scope.userId ||
    version.chapter_id.toLowerCase() !== scope.chapterId ||
    !consistentEditorRead({ scope, metadata: chapter, chapter: content, draft }) ||
    draftBaseStatus(chapter, draft) !== draftBaseStatus(content, draft) ||
    !chapter.git_ref ||
    !matchesVersionState(receipt, chapter, body.base_git_ref, operation.previousStatus, "author_publish") ||
    draft.draft_revision < cleared ||
    (reused && saved.edit.content !== saved.snapshot.published) ||
    (chapter.git_ref === version.sha && content.content_markdown !== saved.edit.content) ||
    (draft.draft_revision === cleared && draft.has_unpublished_draft)
  )
    throw new UncommittedQueryError("正式版、审核状态或草稿清理结果与本次保存不一致。");
  const basis =
    chapter.git_ref === version.sha && draft.draft_revision === cleared
      ? Object.freeze({
          chapter_revision: chapter.revision,
          base_git_ref: chapter.git_ref,
          draft_revision: cleared
        })
      : null;
  return Object.freeze({
    revision: chapter.revision,
    status: chapter.status,
    sha: chapter.git_ref,
    reused,
    basis
  });
}
