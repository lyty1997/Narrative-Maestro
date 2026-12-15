/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按当前会话读取历史列表和不可变版本，显示前再次校验缓存。
 */

import { useCallback, useMemo } from "react";
import { useQuery, useQueryClient, type Query, type UseQueryResult } from "@tanstack/react-query";
import type { ChapterDiffResource, ChapterVersionContentResource } from "@narrative-maestro/shared";
import { isTemporaryApiReadFailure } from "../../api/client.ts";
import { CursorReadAuthorityError, hasVerifiedCursorPages } from "../../api/query-options.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useCursorList, type CursorListResult } from "../../api/use-cursor-list.ts";
import {
  checkDirection,
  checkVersion,
  VersionIdentityError,
  type HistoryItem,
  type VersionPage,
  type VersionRequest,
  type DiffRequest
} from "./api.ts";
import {
  projectVersions,
  versionListOptions,
  versionContentOptions,
  versionDiffOptions,
  type VersionPages
} from "./queries.ts";

const empty: readonly HistoryItem[] = Object.freeze([]);
export type VersionsResult = CursorListResult<readonly HistoryItem[]> & {
  readonly versions: readonly HistoryItem[];
  readonly current: () => boolean;
};

export function useVersions(chapterId: string): VersionsResult {
  const client = useQueryClient();
  const options = useMemo(
    () => ({
      ...versionListOptions(client, chapterId),
      enabled: () => !isRetiredSessionQueryClient(client),
      select(data: VersionPages): readonly HistoryItem[] | VersionIdentityError {
        try {
          return projectVersions(data, chapterId);
        } catch (error) {
          if (error instanceof VersionIdentityError) return error;
          throw error;
        }
      }
    }),
    [client, chapterId]
  );
  const access = useCallback(
    (entry: Pick<Query<VersionPage, Error, VersionPages>, "state">) => {
      const { data, error } = entry.state;
      if (
        !data ||
        (error && !(error instanceof CursorReadAuthorityError) && !isTemporaryApiReadFailure(error)) ||
        options.select(data) instanceof Error
      )
        return "stop";
      return hasVerifiedCursorPages(client, entry) ? "next" : "refresh";
    },
    [client, options]
  );
  const { result, rows, current } = useCursorList(
    options,
    access,
    () => new CursorReadAuthorityError("章节版本列表已失效，请刷新")
  );
  return { ...result, versions: rows ?? empty, current };
}

export function useVersion(input: VersionRequest): UseQueryResult<Readonly<ChapterVersionContentResource>> {
  const client = useQueryClient();
  const { chapter_id, sha } = input;
  const select = useCallback(
    (data: Readonly<ChapterVersionContentResource>) => checkVersion({ chapter_id, sha }, data),
    [chapter_id, sha]
  );
  return useQuery({
    ...versionContentOptions(input),
    enabled: () => !isRetiredSessionQueryClient(client),
    select
  });
}

export function useVersionDiff(input: DiffRequest): UseQueryResult<Readonly<ChapterDiffResource>> {
  const client = useQueryClient();
  const { chapter_id, base, head } = input;
  const select = useCallback(
    (data: Readonly<ChapterDiffResource>) => checkDirection({ chapter_id, base, head }, data),
    [chapter_id, base, head]
  );
  return useQuery({
    ...versionDiffOptions(input),
    enabled: () => !isRetiredSessionQueryClient(client),
    select
  });
}
