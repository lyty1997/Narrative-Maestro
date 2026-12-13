"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按完整正文模式读取章节，并在消费缓存时核验当前项目归属。
 */

import { UuidSchema, type ChapterResource } from "@narrative-maestro/shared";
import { useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { isTemporaryApiReadFailure } from "../../api/client.ts";
import { qk } from "../../api/query-keys.ts";
import { createChapterDetailQueryOptions } from "../../api/query-options.ts";
import { queryInvalidationGeneration } from "../../api/query-policy.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import {
  ChapterDetailContractError,
  ChapterProjectMismatchError,
  fetchChapterDetail,
  validateChapterDetail
} from "./detail-api.ts";

type RawQuery = UseQueryResult<Readonly<ChapterResource>>;
interface ChapterReadProof {
  readonly client: QueryClient;
  readonly query: object;
  readonly generation: number;
}
// 查询结果只能由其原 Query 和未变化的失效代次证明；不同观察者共享同一证明。
const readProofs = new WeakMap<object, ChapterReadProof>();
export type ChapterDetailQueryResult = Pick<
  RawQuery,
  "error" | "status" | "fetchStatus" | "isPending" | "isError" | "isSuccess" | "isFetching" | "refetch"
> & {
  readonly chapter: Readonly<ChapterResource> | null;
  // 只用于保持已有 UI 所有者挂载，读取尚未完成时不能作为动作授权。
  readonly retainedChapter: Readonly<ChapterResource> | null;
};

export function useChapterDetail(
  projectId: string,
  chapterId: string,
  includeContent: boolean
): ChapterDetailQueryResult {
  const client = useQueryClient();
  if (
    !UuidSchema.safeParse(projectId).success ||
    projectId !== projectId.toLowerCase() ||
    !UuidSchema.safeParse(chapterId).success ||
    chapterId !== chapterId.toLowerCase() ||
    typeof includeContent !== "boolean"
  )
    throw new ChapterDetailContractError("章节详情需要规范的项目、章节和正文模式");
  const key = useMemo(() => qk.chapter(chapterId, includeContent), [chapterId, includeContent]);
  const options = useMemo(() => {
    const cached = () => client.getQueryCache().find({ queryKey: key, exact: true });
    return {
      ...createChapterDetailQueryOptions(chapterId, includeContent, async (request, context) => {
        if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
        const query = cached();
        const generation = query === undefined ? undefined : queryInvalidationGeneration(client, query);
        if (query === undefined || generation === undefined)
          throw new ChapterDetailContractError("章节读取缺少可验证的查询身份");
        const chapter = await fetchChapterDetail(request, context);
        context.signal.throwIfAborted();
        if (
          isRetiredSessionQueryClient(client) ||
          cached() !== query ||
          queryInvalidationGeneration(client, query) !== generation
        )
          throw new ChapterDetailContractError("章节读取期间已失效，请重新读取");
        readProofs.set(chapter, { client, query, generation });
        return chapter;
      }),
      enabled: () => !isRetiredSessionQueryClient(client),
      structuralSharing(_previous: unknown, next: unknown): unknown {
        const proof = next !== null && typeof next === "object" ? readProofs.get(next) : undefined;
        const query = cached();
        // queryFn 返回到缓存提交之间也可能发生失效或 Query 替换。
        if (
          proof === undefined ||
          query === undefined ||
          proof.client !== client ||
          proof.query !== query ||
          queryInvalidationGeneration(client, query) !== proof.generation ||
          isRetiredSessionQueryClient(client)
        )
          throw new ChapterDetailContractError("章节提交缓存时已失效，请重新读取");
        return next;
      }
    };
  }, [chapterId, client, includeContent, key]);
  const query: RawQuery = useQuery(options);
  // Query observer 不一定把“失效但未重读”视为已使用字段变化；订阅 Query 身份和失效代次本身。
  const subscribeCache = useCallback(
    (listener: () => void) =>
      client.getQueryCache().subscribe(() => {
        listener();
      }),
    [client]
  );
  const readEntry = useCallback(
    () => client.getQueryCache().find({ queryKey: key, exact: true }),
    [client, key]
  );
  const entry = useSyncExternalStore(subscribeCache, readEntry, () => undefined);
  const readGeneration = useCallback(
    () => (entry === undefined ? undefined : queryInvalidationGeneration(client, entry)),
    [client, entry]
  );
  const generation = useSyncExternalStore(subscribeCache, readGeneration, () => undefined);
  const projection = useMemo(() => {
    if (query.data === undefined) return { chapter: null, proofGeneration: undefined, error: null };
    try {
      const proof = readProofs.get(query.data);
      if (proof?.client !== client || proof.query !== entry)
        throw new ChapterDetailContractError("章节缓存缺少当前读取的有效证明");
      const chapter = validateChapterDetail(query.data, {
        chapter_id: chapterId,
        include_content: includeContent ? "true" : "false"
      });
      if (chapter.project_id.toLowerCase() !== projectId)
        return {
          chapter: null,
          proofGeneration: undefined,
          error: new ChapterProjectMismatchError("章节不属于当前项目")
        };
      // 校验后的快照只随原始数据或身份变化；单纯代次变化不能重置下游 effect。
      return { chapter, proofGeneration: proof.generation, error: null };
    } catch (error: unknown) {
      return {
        chapter: null,
        proofGeneration: undefined,
        error:
          error instanceof ChapterDetailContractError
            ? error
            : new ChapterDetailContractError("章节详情不可验证")
      };
    }
  }, [chapterId, client, entry, includeContent, projectId, query.data]);
  const retired = isRetiredSessionQueryClient(client);
  const invalidated = client.getQueryState(key)?.isInvalidated === true;
  const awaitingAuthority = query.isSuccess && (invalidated || query.fetchStatus !== "idle");
  const waiting = awaitingAuthority && query.fetchStatus !== "idle";
  const staleError =
    awaitingAuthority && !waiting ? new ChapterDetailContractError("章节详情已失效，请重新读取") : null;
  const proofError =
    projection.chapter !== null && projection.proofGeneration !== generation
      ? new ChapterDetailContractError("章节缓存缺少当前读取的有效证明")
      : null;
  const error = query.error ?? projection.error ?? proofError ?? staleError;
  const isError = query.isError || projection.error !== null || proofError !== null || staleError !== null;
  const isSuccess =
    !retired && query.isSuccess && !awaitingAuthority && !isError && projection.chapter !== null;
  const retainedChapter =
    !retired && (waiting || (query.isError && isTemporaryApiReadFailure(query.error)))
      ? projection.chapter
      : null;
  const queryRefetch = query.refetch;
  const refetch = useCallback<RawQuery["refetch"]>(
    (refetchOptions) => {
      if (isRetiredSessionQueryClient(client))
        return Promise.reject(new DOMException("Session 已轮换", "AbortError"));
      return queryRefetch(refetchOptions);
    },
    [client, queryRefetch]
  );
  return {
    chapter: isSuccess ? projection.chapter : null,
    retainedChapter,
    error,
    status: retired ? "pending" : isError ? "error" : waiting ? "pending" : query.status,
    fetchStatus: query.fetchStatus,
    isPending: query.isPending || waiting || retired,
    isError,
    isSuccess,
    isFetching: query.isFetching,
    refetch
  };
}
