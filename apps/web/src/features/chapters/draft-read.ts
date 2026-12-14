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
import type { QueryClient } from "@tanstack/react-query";
import { captureChapterFailure } from "./chapter-request.ts";
import { z } from "zod";
import { defineEndpoint, requestJson } from "../../api/client.ts";
import { waitForOperation } from "../../api/operation-utils.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { draftOrigin, sameDraftVersion } from "./draft-basis.ts";

const readDraftEndpoint = defineEndpoint({
  method: "GET",
  path: ({ chapter_id }) => `/api/v1/chapters/${chapter_id}/draft`,
  requestSchema: z.strictObject({ chapter_id: UuidSchema.refine((id) => id === id.toLowerCase()) }),
  responseSchema: DraftResourceSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export class DraftReadMismatchError extends Error {
  override readonly name = "DraftReadMismatchError";
  constructor(message = "工作稿与当前章节信息不一致，请重新读取。") {
    super(message);
  }
}

export async function readChapterDraft(
  client: QueryClient,
  chapterId: string,
  signal: AbortSignal,
  traceId?: string
): Promise<Readonly<DraftResource>> {
  signal.throwIfAborted();
  const report = captureChapterFailure(client, chapterId);
  try {
    // 与章节查询共用取消边界。离页或超时后，即使响应迟到也不再等待和消费。
    const response = await waitForOperation(
      requestJson(readDraftEndpoint, {
        input: { chapter_id: chapterId },
        context: createQueryOperationContextOwner()(signal, traceId)
      }),
      signal
    );
    signal.throwIfAborted();
    if (response.data.chapter_id.toLowerCase() !== chapterId) throw new DraftReadMismatchError();
    return Object.freeze(response.data);
  } catch (error) {
    if (!signal.aborted) report(error);
    throw error;
  }
}

export function matchesChapterDraft(
  chapter: Readonly<ChapterResource>,
  draft: Readonly<DraftResource>
): boolean {
  return sameDraftVersion(chapter, draft) && chapter.draft_updated_at === draft.draft_updated_at;
}

/** 审核或回退只改变正式版。来源未知与已知的未发布章节（空 Git 引用）含义不同。 */
export function draftBaseStatus(
  chapter: Readonly<ChapterResource>,
  draft: Readonly<DraftResource>
): "empty" | "unknown" | "changed" | "current" {
  if (!matchesChapterDraft(chapter, draft)) throw new DraftReadMismatchError();
  return draftOrigin(chapter, draft);
}
