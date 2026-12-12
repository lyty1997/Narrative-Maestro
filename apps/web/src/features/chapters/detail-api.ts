/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：读取章节详情并校验章节身份、审核归属与正文模式。
 */

import { ChapterResourceSchema, UuidSchema, type ChapterResource } from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson } from "../../api/client.ts";
import type { ChapterDetailRequest, QueryOperationContext } from "../../api/query-options.ts";

const ChapterDetailRequestSchema = z
  .object({
    chapter_id: UuidSchema.refine((id) => id === id.toLowerCase()),
    include_content: z.enum(["true", "false"])
  })
  .strict();

export const chapterDetailEndpoint = defineEndpoint({
  method: "GET",
  path: ({ chapter_id, include_content }) =>
    `/api/v1/chapters/${encodeURIComponent(chapter_id)}?include_content=${include_content}`,
  requestSchema: ChapterDetailRequestSchema,
  responseSchema: ChapterResourceSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export class ChapterDetailContractError extends Error {
  override readonly name = "ChapterDetailContractError";
}

export class ChapterProjectMismatchError extends Error {
  override readonly name = "ChapterProjectMismatchError";
}

function freezeSnapshot<T extends object>(value: T): Readonly<T> {
  const pending: object[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    const children: unknown[] = Object.values(current);
    for (const child of children) {
      if (child !== null && typeof child === "object") pending.push(child);
    }
    Object.freeze(current);
  }
  return value;
}

/** HTTP 与 cache 消费边界都按同一个章节及显式正文模式校验。 */
export function validateChapterDetail(
  value: unknown,
  request: ChapterDetailRequest
): Readonly<ChapterResource> {
  const parsedRequest = ChapterDetailRequestSchema.safeParse(request);
  if (!parsedRequest.success) throw new ChapterDetailContractError("章节详情请求身份或正文模式无效");
  const parsed = ChapterResourceSchema.safeParse(value);
  if (!parsed.success) throw new ChapterDetailContractError("章节详情不符合资源合同");
  const chapter = parsed.data;
  if (
    chapter.id.toLowerCase() !== parsedRequest.data.chapter_id ||
    (chapter.latest_review !== undefined &&
      chapter.latest_review.chapter_id.toLowerCase() !== parsedRequest.data.chapter_id) ||
    (parsedRequest.data.include_content === "false" && chapter.content_markdown !== undefined) ||
    (parsedRequest.data.include_content === "true" &&
      (chapter.content_markdown === undefined || chapter.git_ref === null))
  )
    throw new ChapterDetailContractError("章节详情身份、审核归属或正文模式不一致");
  return freezeSnapshot(chapter);
}

export async function fetchChapterDetail(
  request: ChapterDetailRequest,
  context: QueryOperationContext
): Promise<Readonly<ChapterResource>> {
  const snapshot = Object.freeze(ChapterDetailRequestSchema.parse(request));
  const response = await requestJson(chapterDetailEndpoint, { input: snapshot, context });
  context.signal.throwIfAborted();
  return validateChapterDetail(response.data, snapshot);
}
