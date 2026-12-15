/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：读取已登记的版本、不可变正文及有向差异，入缓存之前核对完整身份。
 */

import {
  ChapterDiffResourceSchema,
  ChapterVersionContentResourceSchema,
  ChapterVersionResourceSchema,
  GitRefSchema,
  UuidSchema,
  type ChapterDiffResource,
  type ChapterVersionContentResource,
  type ChapterVersionResource
} from "@narrative-maestro/shared";
import { z } from "zod";
import { defineEndpoint, requestJson } from "../../api/client.ts";
import { validateCursorPageMeta } from "../../api/cursor-page.ts";
import {
  VERSION_PAGE_SIZE,
  type ChapterVersionListRequest,
  type QueryOperationContext
} from "../../api/query-options.ts";

const chapterId = UuidSchema.refine((id) => id === id.toLowerCase());
const listSchema = z.strictObject({
  chapter_id: chapterId,
  limit: z.literal(VERSION_PAGE_SIZE),
  cursor: z.string().min(1).optional()
});
const versionSchema = z.strictObject({ chapter_id: chapterId, sha: GitRefSchema });
const directionSchema = z.strictObject({ chapter_id: chapterId, base: GitRefSchema, head: GitRefSchema });
export type VersionRequest = Readonly<z.infer<typeof versionSchema>>;
export type DiffRequest = Readonly<z.infer<typeof directionSchema>>;
const policy = { csrf: "none", idempotency: "forbidden", response: "json" } as const;
const listEndpoint = defineEndpoint({
  method: "GET",
  requestSchema: listSchema,
  responseSchema: z.array(ChapterVersionResourceSchema.strict()).max(VERSION_PAGE_SIZE),
  path: ({ chapter_id, limit, cursor }) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== undefined) query.set("cursor", cursor);
    return `/api/v1/chapters/${chapter_id}/versions?${query.toString()}`;
  },
  policy
});
const versionEndpoint = defineEndpoint({
  method: "GET",
  requestSchema: versionSchema,
  responseSchema: ChapterVersionContentResourceSchema.strict(),
  path: ({ chapter_id, sha }) => `/api/v1/chapters/${chapter_id}/versions/${sha}`,
  policy
});
const diffEndpoint = defineEndpoint({
  method: "GET",
  requestSchema: directionSchema,
  responseSchema: ChapterDiffResourceSchema.strict(),
  path: ({ chapter_id, base, head }) =>
    `/api/v1/chapters/${chapter_id}/diff?${new URLSearchParams({ base, head }).toString()}`,
  policy
});

export class VersionIdentityError extends Error {
  override readonly name = "VersionIdentityError";
}
export type HistoryItem = Readonly<ChapterVersionResource>;
export interface VersionPage {
  readonly chapterId: string;
  readonly items: readonly HistoryItem[];
  readonly cursor: string | null;
  readonly next_cursor: string | null;
}

export async function fetchVersionPage(
  request: ChapterVersionListRequest,
  context: QueryOperationContext
): Promise<VersionPage> {
  const input = listSchema.parse(request);
  const response = await requestJson(listEndpoint, { input, context });
  context.signal.throwIfAborted();
  const page = validateCursorPageMeta(
    response.page,
    { limit: input.limit, ...(input.cursor === undefined ? {} : { cursor: input.cursor }) },
    response.data.length
  );
  if (response.data.some((item) => item.chapter_id.toLowerCase() !== input.chapter_id))
    throw new VersionIdentityError("版本不属于请求章节");
  return Object.freeze({
    chapterId: input.chapter_id,
    cursor: page.cursor,
    next_cursor: page.next_cursor,
    items: Object.freeze(response.data.map((item) => Object.freeze(item)))
  });
}

// 即使缓存已有数据，消费方也须确认版本和方向，不能以当前选择给旧正文换标题。
export function checkVersion(input: VersionRequest, value: unknown): Readonly<ChapterVersionContentResource> {
  const parsed = ChapterVersionContentResourceSchema.strict().safeParse(value);
  if (
    !parsed.success ||
    parsed.data.chapter_id.toLowerCase() !== input.chapter_id ||
    parsed.data.sha !== input.sha
  )
    throw new VersionIdentityError("正文的章节或版本与选择不符");
  return Object.freeze(parsed.data);
}
export function checkDirection(input: DiffRequest, value: unknown): Readonly<ChapterDiffResource> {
  const parsed = ChapterDiffResourceSchema.strict().safeParse(value);
  if (
    !parsed.success ||
    parsed.data.chapter_id.toLowerCase() !== input.chapter_id ||
    parsed.data.base_sha !== input.base ||
    parsed.data.head_sha !== input.head
  )
    throw new VersionIdentityError("版本对比的章节、起点或终点与选择不符");
  Object.freeze(parsed.data.stats);
  return Object.freeze(parsed.data);
}

export async function fetchVersion(
  request: VersionRequest,
  context: QueryOperationContext
): Promise<Readonly<ChapterVersionContentResource>> {
  const input = versionSchema.parse(request);
  const response = await requestJson(versionEndpoint, { input, context });
  context.signal.throwIfAborted();
  return checkVersion(input, response.data);
}
export async function fetchVersionDiff(
  request: DiffRequest,
  context: QueryOperationContext
): Promise<Readonly<ChapterDiffResource>> {
  const input = directionSchema.parse(request);
  const response = await requestJson(diffEndpoint, { input, context });
  context.signal.throwIfAborted();
  return checkDirection(input, response.data);
}
