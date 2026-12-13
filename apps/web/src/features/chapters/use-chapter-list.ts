"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按项目读取章节无限分页，只投影同一游标链中的权威章节。
 */

import { UuidSchema } from "@narrative-maestro/shared";
import { useQueryClient, type InfiniteData, type Query, type QueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { chapterProjectMissing, subscribeChapterProjects } from "../../api/chapter-project.ts";
import { isTemporaryApiReadFailure } from "../../api/client.ts";
import type { KnownApiErrorPresentation } from "../../api/errors.ts";
import { qk } from "../../api/query-keys.ts";
import {
  hasVerifiedCursorPages,
  createChapterListInfiniteQueryOptions,
  CursorReadAuthorityError,
  withCursorChain
} from "../../api/query-options.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useCursorList, type CursorListResult } from "../../api/use-cursor-list.ts";
import {
  fetchChapterListPage,
  ChapterListIdentityError,
  type ChapterListItem,
  type ChapterListPage
} from "./api.ts";

const EMPTY_CHAPTERS: readonly ChapterListItem[] = Object.freeze([]);

/** 规则和创建也能确认项目缺失，不能依赖章节列表条目仍在缓存中。 */
export function useMissingChapterProject(projectId: string): KnownApiErrorPresentation | null {
  const client = useQueryClient();
  const subscribe = useCallback((notify: () => void) => subscribeChapterProjects(client, notify), [client]);
  return useSyncExternalStore(
    subscribe,
    () => chapterProjectMissing(client, projectId),
    () => null
  );
}

export class ChapterListProjectionError extends Error {
  override readonly name = "ChapterListProjectionError";
}

export class ChapterListAuthorityError extends Error {
  override readonly name = "ChapterListAuthorityError";
}

type ChapterPages = InfiniteData<ChapterListPage, string | null>;
type ChapterRows = readonly ChapterListItem[];
type ChapterQuery = Pick<Query<ChapterListPage, Error, ChapterPages>, "state">;
class ChapterPageChain {
  readonly rows: ChapterListItem[] = [];
  private readonly cursors = new Set<string | null>();
  private readonly ids = new Set<string>();
  private next: string | null = null;

  constructor(private readonly projectId: string) {}

  append(page: ChapterListPage, pageParam: string | null | undefined): void {
    if (
      pageParam === undefined ||
      pageParam !== this.next ||
      page.cursor !== pageParam ||
      page.projectId !== this.projectId
    ) {
      throw new ChapterListProjectionError("Chapter 页的项目或游标身份不一致");
    }
    if (this.cursors.has(pageParam)) throw new ChapterListProjectionError("Chapter cursor 重复");
    this.cursors.add(pageParam);
    if (
      page.next_cursor !== null &&
      (page.next_cursor.length === 0 ||
        page.next_cursor === page.cursor ||
        page.items.length === 0 ||
        this.cursors.has(page.next_cursor))
    ) {
      throw new ChapterListProjectionError("Chapter cursor 无法推进或发生回环");
    }
    for (const chapter of page.items) {
      const id = chapter.id.toLowerCase();
      const previous = this.rows.at(-1);
      if (
        this.ids.has(id) ||
        chapter.project_id.toLowerCase() !== this.projectId ||
        (previous !== undefined &&
          (chapter.chapter_number < previous.chapter_number ||
            (chapter.chapter_number === previous.chapter_number && id <= previous.id.toLowerCase())))
      ) {
        throw new ChapterListProjectionError("Chapter 行重复、乱序或不属于当前项目");
      }
      this.ids.add(id);
      this.rows.push(chapter);
    }
    this.next = page.next_cursor;
  }

  restore(data: ChapterPages): void {
    if (data.pages.length !== data.pageParams.length)
      throw new ChapterListProjectionError("Chapter 页与游标数量不一致");
    for (const [index, page] of data.pages.entries()) this.append(page, data.pageParams[index]);
  }
}

export function projectAuthoritativeChapters(data: ChapterPages, projectId: string): ChapterRows {
  const chain = new ChapterPageChain(projectId);
  chain.restore(data);
  return Object.freeze(chain.rows);
}

function chapterListOptions(client: QueryClient, projectId: string) {
  const key = qk.chapters(projectId);
  return createChapterListInfiniteQueryOptions(
    projectId,
    withCursorChain(client, key, fetchChapterListPage, () => new ChapterPageChain(projectId))
  );
}

export type ChapterListQueryResult = CursorListResult<ChapterRows> & {
  readonly chapters: ChapterRows;
};

export function useChapterList(projectId: string): ChapterListQueryResult {
  const client = useQueryClient();
  const canonicalProjectId = UuidSchema.parse(projectId);
  if (canonicalProjectId !== canonicalProjectId.toLowerCase())
    throw new ChapterListIdentityError("projectId 必须为规范 UUID");
  const options = useMemo(
    () => ({
      ...chapterListOptions(client, canonicalProjectId),
      enabled: () => !isRetiredSessionQueryClient(client),
      select(data: ChapterPages): ChapterRows | ChapterListProjectionError {
        try {
          return projectAuthoritativeChapters(data, canonicalProjectId);
        } catch (error: unknown) {
          if (error instanceof ChapterListProjectionError) return error;
          throw error;
        }
      }
    }),
    [client, canonicalProjectId]
  );
  const pageAccess = useCallback(
    (entry: ChapterQuery) => {
      const { data, error } = entry.state;
      if (
        !data ||
        (error &&
          !(error instanceof ChapterListAuthorityError) &&
          !(error instanceof CursorReadAuthorityError) &&
          !isTemporaryApiReadFailure(error)) ||
        options.select(data) instanceof ChapterListProjectionError
      )
        return "stop";
      return hasVerifiedCursorPages(client, entry) ? "next" : "refresh";
    },
    [client, options]
  );
  const { result, rows } = useCursorList(
    options,
    pageAccess,
    () => new ChapterListAuthorityError("章节列表已失效，请刷新")
  );
  return { ...result, chapters: rows ?? EMPTY_CHAPTERS };
}
