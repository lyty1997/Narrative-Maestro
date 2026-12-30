/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按章节复核版本游标链，为正文和差异分别绑定 SHA 与明确方向。
 */

import {
  ChapterVersionResourceSchema,
  UuidSchema,
  type ChapterDiffResource,
  type ChapterVersionContentResource
} from "@narrative-maestro/shared";
import {
  queryOptions,
  type InfiniteData,
  type QueryClient,
  type UseQueryOptions
} from "@tanstack/react-query";
import { queryReadTrace, queryReadSignal } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import {
  createQueryOperationContextOwner,
  createVersionListQueryOptions,
  type ChapterVersionListRequest,
  VERSION_PAGE_SIZE,
  withCursorChain
} from "../../api/query-options.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import {
  fetchVersionPage,
  fetchVersion,
  fetchVersionDiff,
  VersionIdentityError,
  type HistoryItem,
  type VersionPage,
  type VersionRequest,
  type DiffRequest
} from "./api.ts";

export type VersionPages = InfiniteData<VersionPage, string | null>;

// 服务端按创建时刻降序，毫秒相同时再按 SHA 降序。不能跳过重复项，否则分页缺口会被隐藏。
class VersionChain {
  readonly rows: HistoryItem[] = [];
  private readonly cursors = new Set<string | null>();
  private readonly identities = new Set<string>();
  private next: string | null = null;
  constructor(private readonly chapterId: string) {}

  append(page: VersionPage | undefined, param: string | null | undefined): void {
    if (
      !page ||
      param === undefined ||
      page.chapterId !== this.chapterId ||
      param !== this.next ||
      page.cursor !== param ||
      this.cursors.has(param) ||
      !Array.isArray(page.items) ||
      page.items.length > VERSION_PAGE_SIZE
    )
      throw new VersionIdentityError("版本分页与章节或游标不一致");
    this.cursors.add(param);
    const next = page.next_cursor;
    if (next !== null && (typeof next !== "string" || !next || !page.items.length || this.cursors.has(next)))
      throw new VersionIdentityError("版本游标无效或重复");
    for (const raw of page.items) {
      const parsed = ChapterVersionResourceSchema.strict().safeParse(raw);
      if (!parsed.success || parsed.data.chapter_id.toLowerCase() !== this.chapterId)
        throw new VersionIdentityError("列表含有未知版本");
      const item = parsed.data;
      const previous = this.rows.at(-1);
      const order = previous ? Date.parse(item.created_at) - Date.parse(previous.created_at) : 0;
      if (
        this.identities.has(item.sha) ||
        !Number.isFinite(order) ||
        order > 0 ||
        (previous && order === 0 && item.sha >= previous.sha)
      )
        throw new VersionIdentityError("章节版本重复或顺序错误");
      this.rows.push(Object.freeze(item));
      this.identities.add(item.sha);
    }
    this.next = next;
  }

  restore(data: VersionPages | undefined): void {
    if (
      !Array.isArray(data?.pages) ||
      !Array.isArray(data.pageParams) ||
      !data.pages.length ||
      data.pages.length !== data.pageParams.length
    )
      throw new VersionIdentityError("版本页与游标数量不一致");
    for (const [index, page] of data.pages.entries()) this.append(page, data.pageParams[index]);
  }
}

export function projectVersions(data: VersionPages, chapterId: string): readonly HistoryItem[] {
  const chain = new VersionChain(chapterId);
  chain.restore(data);
  return Object.freeze(chain.rows);
}

export function versionListOptions(
  client: QueryClient,
  chapterId: string
): ReturnType<typeof createVersionListQueryOptions<VersionPage>> {
  if (!UuidSchema.safeParse(chapterId).success || chapterId !== chapterId.toLowerCase())
    throw new VersionIdentityError("章节身份无效");
  return createVersionListQueryOptions(
    chapterId,
    withCursorChain<ChapterVersionListRequest, VersionPage>(
      client,
      qk.chapterVersions(chapterId),
      fetchVersionPage,
      () => new VersionChain(chapterId)
    )
  );
}

function assertKey(key: readonly unknown[], mode: "versions" | "diff", size: number): void {
  if (key.length !== size || key[0] !== "chapters" || key[1] !== mode)
    throw new VersionIdentityError("版本查询身份不完整");
}

type ReadOptions<T, Key extends readonly string[]> = UseQueryOptions<Readonly<T>, Error, Readonly<T>, Key>;
// 只登记本会话内真实 GET 返回的不可变对象。形状相同的缓存注入只能用作无授权的展示。
const versionReads = new WeakMap<object, object>();

export function readVersionTarget(
  client: QueryClient,
  chapterId: string,
  sha: string
): Readonly<ChapterVersionContentResource> | undefined {
  const key = qk.chapterVersionContent(chapterId, sha);
  const query = client
    .getQueryCache()
    .find<Readonly<ChapterVersionContentResource>>({ queryKey: key, exact: true });
  const version = query?.state.data;
  if (
    !query ||
    !version ||
    isRetiredSessionQueryClient(client) ||
    versionReads.get(version) !== query ||
    query.state.fetchStatus !== "idle" ||
    query.state.status !== "success" ||
    query.state.isInvalidated ||
    version.chapter_id.toLowerCase() !== chapterId ||
    version.sha !== sha
  )
    return undefined;
  return version;
}

export function versionContentOptions(
  input: VersionRequest
): ReadOptions<ChapterVersionContentResource, ReturnType<typeof qk.chapterVersionContent>> {
  const context = createQueryOperationContextOwner();
  return queryOptions({
    queryKey: qk.chapterVersionContent(input.chapter_id, input.sha),
    structuralSharing: false,
    queryFn: async ({ client, queryKey, signal }) => {
      if (isRetiredSessionQueryClient(client)) throw new VersionIdentityError("章节会话已失效");
      assertKey(queryKey, "versions", 4);
      const [, , chapter_id, sha] = queryKey;
      const entry = client.getQueryCache().find({ queryKey, exact: true });
      const result = await fetchVersion(
        { chapter_id, sha },
        context(queryReadSignal({ client, queryKey, signal }), queryReadTrace(client, queryKey))
      );
      if (entry) versionReads.set(result, entry);
      return result;
    }
  });
}

export function versionDiffOptions(
  input: DiffRequest
): ReadOptions<ChapterDiffResource, ReturnType<typeof qk.chapterDiff>> {
  const context = createQueryOperationContextOwner();
  return queryOptions({
    queryKey: qk.chapterDiff(input.chapter_id, input.base, input.head),
    queryFn: ({ client, queryKey, signal }) => {
      if (isRetiredSessionQueryClient(client)) throw new VersionIdentityError("章节会话已失效");
      assertKey(queryKey, "diff", 5);
      const [, , chapter_id, base, head] = queryKey;
      return fetchVersionDiff(
        { chapter_id, base, head },
        context(queryReadSignal({ client, queryKey, signal }), queryReadTrace(client, queryKey))
      );
    }
  });
}
