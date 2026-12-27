/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：读取章节游标页并校验请求、分页元数据与项目归属。
 */

import {
  ChapterCatalogWithVolumesSchema,
  ChapterSummarySchema,
  UuidSchema,
  type CatalogVolume,
  type ChapterSummary
} from "@narrative-maestro/shared";
import { z } from "zod";

import { ApiClientContractError, defineEndpoint, requestJson } from "../../api/client.ts";
import { CursorPageContractError, validateCursorPageMeta } from "../../api/cursor-page.ts";
import {
  CHAPTER_LIST_PAGE_SIZE,
  type ChapterListPageRequest,
  type QueryOperationContext
} from "../../api/query-options.ts";

const catalogWithVolumes = defineEndpoint({
  method: "GET",
  path: (id) => "/api/v1/projects/" + id + "/catalog?include_volumes=true",
  requestSchema: UuidSchema,
  responseSchema: ChapterCatalogWithVolumesSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export async function fetchVolumeList(
  projectId: string,
  context: QueryOperationContext
): Promise<readonly CatalogVolume[]> {
  const { data } = await requestJson(catalogWithVolumes, { input: projectId, context });
  const { volumes } = data;
  if (
    new Set(volumes.map((volume) => volume.volume_id.toLowerCase())).size !== volumes.length ||
    new Set(volumes.map((volume) => volume.volume_number)).size !== volumes.length
  ) {
    throw new ChapterListIdentityError("目录中的分卷重复");
  }
  return volumes;
}

export function volumeName(volume: CatalogVolume): string {
  return `第${volume.volume_number}卷` + (volume.title ? "「" + volume.title + "」" : "");
}

const ChapterListPageRequestSchema = z
  .object({
    project_id: UuidSchema.refine((id) => id === id.toLowerCase(), { error: "project_id 必须为规范 UUID" }),
    limit: z.literal(CHAPTER_LIST_PAGE_SIZE),
    // 服务端游标是不透明值；客户端只校验非空并原样传回。
    cursor: z.string().min(1).optional()
  })
  .strict();

export const chapterListEndpoint = defineEndpoint({
  method: "GET",
  path: (request) => {
    const query = new URLSearchParams({ limit: String(request.limit) });
    if (request.cursor !== undefined) query.set("cursor", request.cursor);
    return `/api/v1/projects/${encodeURIComponent(request.project_id)}/chapters?${query.toString()}`;
  },
  requestSchema: ChapterListPageRequestSchema,
  responseSchema: z.array(ChapterSummarySchema.strict()).max(CHAPTER_LIST_PAGE_SIZE),
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export class ChapterListPageContractError extends CursorPageContractError {
  override readonly name = "ChapterListPageContractError";
}

export class ChapterListIdentityError extends Error {
  override readonly name = "ChapterListIdentityError";
}

export type ChapterListItem = Readonly<ChapterSummary>;

export interface ChapterListPage {
  readonly projectId: string;
  readonly items: readonly ChapterListItem[];
  readonly cursor: string | null;
  readonly next_cursor: string | null;
}

export async function fetchChapterListPage(
  request: ChapterListPageRequest,
  context: QueryOperationContext
): Promise<ChapterListPage> {
  const parsed = ChapterListPageRequestSchema.safeParse(request);
  if (!parsed.success) throw new ApiClientContractError("invalid_request", "Chapter list 请求不符合合同");
  // 归属与分页只以发送前的快照为准，调用方修改原对象不能改变响应所属项目。
  const snapshot = Object.freeze(parsed.data);
  const response = await requestJson(chapterListEndpoint, { input: snapshot, context });
  const page = validateCursorPageMeta(
    response.page,
    { limit: snapshot.limit, ...(snapshot.cursor === undefined ? {} : { cursor: snapshot.cursor }) },
    response.data.length,
    ChapterListPageContractError
  );
  for (const chapter of response.data) {
    if (chapter.project_id.toLowerCase() !== snapshot.project_id) {
      throw new ChapterListIdentityError("Chapter 列表响应不属于请求项目");
    }
  }
  return Object.freeze({
    projectId: snapshot.project_id,
    items: Object.freeze(response.data.map((chapter) => Object.freeze(chapter))),
    cursor: page.cursor,
    next_cursor: page.next_cursor
  });
}
