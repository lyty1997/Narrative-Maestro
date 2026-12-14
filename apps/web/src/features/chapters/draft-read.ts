/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对单次服务端草稿读取的章节身份，防止把另一时刻的工作稿拼到当前章节。
 */

import {
  DraftResourceSchema,
  UuidSchema,
  type ChapterResource,
  type DraftResource
} from "@narrative-maestro/shared";
import { z } from "zod";
import { defineEndpoint, requestJson } from "../../api/client.ts";
import { waitForOperation } from "../../api/operation-utils.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";

const readDraftEndpoint = defineEndpoint({
  method: "GET",
  path: ({ chapter_id }) => `/api/v1/chapters/${chapter_id}/draft`,
  requestSchema: z.strictObject({ chapter_id: UuidSchema.refine((id) => id === id.toLowerCase()) }),
  responseSchema: DraftResourceSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export class DraftReadMismatchError extends Error {
  override readonly name = "DraftReadMismatchError";
  constructor() {
    super("工作稿与当前章节信息不一致，请重新读取。");
  }
}

export async function readChapterDraft(
  chapterId: string,
  signal: AbortSignal
): Promise<Readonly<DraftResource>> {
  signal.throwIfAborted();
  // 与章节查询共用取消边界。离页或超时后，即使响应迟到也不再等待和消费。
  const response = await waitForOperation(
    requestJson(readDraftEndpoint, {
      input: { chapter_id: chapterId },
      context: createQueryOperationContextOwner()(signal)
    }),
    signal
  );
  signal.throwIfAborted();
  if (response.data.chapter_id.toLowerCase() !== chapterId) throw new DraftReadMismatchError();
  return Object.freeze(response.data);
}

export function matchesChapterDraft(
  chapter: Readonly<ChapterResource>,
  draft: Readonly<DraftResource>
): boolean {
  return (
    chapter.id.toLowerCase() === draft.chapter_id.toLowerCase() &&
    chapter.draft_revision === draft.draft_revision &&
    chapter.has_unpublished_draft === draft.has_unpublished_draft &&
    chapter.draft_updated_at === draft.draft_updated_at
  );
}

/** 审核或回退只改变正式版。来源未知与已知的未发布章节（空 Git 引用）含义不同。 */
export function draftBaseStatus(
  chapter: Readonly<ChapterResource>,
  draft: Readonly<DraftResource>
): "empty" | "unknown" | "changed" | "current" {
  if (!matchesChapterDraft(chapter, draft)) throw new DraftReadMismatchError();
  if (!draft.has_unpublished_draft) return "empty";
  if (draft.draft_base_chapter_revision === null) return "unknown";
  return draft.draft_base_chapter_revision === chapter.revision &&
    draft.draft_base_git_ref === chapter.git_ref
    ? "current"
    : "changed";
}
