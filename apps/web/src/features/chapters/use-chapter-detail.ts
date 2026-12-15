"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按完整正文模式读取章节，并在消费缓存时核验当前项目归属。
 */

import { UuidSchema, type ChapterResource } from "@narrative-maestro/shared";
import {
  hashKey,
  useQuery,
  useQueryClient,
  type QueryClient,
  type RefetchOptions,
  type UseQueryResult
} from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";

import { isTemporaryApiReadFailure } from "../../api/client.ts";
import { waitForOperation } from "../../api/operation-utils.ts";
import {
  isTimedOutRefresh,
  QueryReadTimeoutError,
  readCommittedQuery,
  readWithQuerySignal,
  UncommittedQueryError,
  withQueryReadTimeout
} from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { createChapterDetailQueryOptions } from "../../api/query-options.ts";
import { queryInvalidationGeneration, subscribeQueryInvalidations } from "../../api/query-policy.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useViewRefetch } from "../../api/use-view-refetch.ts";
import {
  allowAutomaticRefetch,
  canRetryChapterBody,
  invalidateOnChapterHandoff
} from "./chapter-observation.ts";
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
  readonly chapter: Readonly<ChapterResource>;
}
interface CommittedChapterRead extends ChapterReadProof {
  readonly continuity: symbol;
  superseded?: boolean;
  temporaryFailureGeneration?: number;
  timeoutGeneration?: number;
}
/** 可能有另一个正文模式的读取已经观察到更新的提交。旧响应不能让缓存版本倒退。 */
export class ChapterReadBehindError extends ChapterDetailContractError {}

export function isTemporaryChapterReadFailure(error: unknown): boolean {
  return (
    error instanceof ChapterReadBehindError ||
    error instanceof QueryReadTimeoutError ||
    isTemporaryApiReadFailure(error)
  );
}

// 每个 GET 只能提交一次。所有观察者共享当前 Query 的最后一次提交。
const pendingReads = new WeakMap<object, ChapterReadProof>();
const committedReads = new WeakMap<object, CommittedChapterRead>();
export type ChapterDetailQueryResult = Pick<
  RawQuery,
  "error" | "status" | "fetchStatus" | "isPending" | "isError" | "isSuccess" | "isFetching"
> & {
  readonly refetch: (settings?: RefetchOptions) => Promise<void>;
  readonly chapter: Readonly<ChapterResource> | null;
  // 只用于保持已有 UI 所有者挂载，读取尚未完成时不能作为动作授权。
  readonly retainedChapter: Readonly<ChapterResource> | null;
  readonly refreshTimedOut: boolean;
  // 只读展示已从 Git 取得的固定版本。调用方须核对元数据的 git_ref，不可用作当前章节或写入证明。
  readonly publishedVersion: { readonly gitRef: string; readonly markdown: string } | null;
};

export interface ChapterRoute {
  readonly projectId: string;
  readonly chapterId: string;
}

function assertDetailRoute(projectId: string, chapterId: string, includeContent: boolean): void {
  if (
    !UuidSchema.safeParse(projectId).success ||
    projectId !== projectId.toLowerCase() ||
    !UuidSchema.safeParse(chapterId).success ||
    chapterId !== chapterId.toLowerCase() ||
    typeof includeContent !== "boolean"
  )
    throw new ChapterDetailContractError("章节详情需要规范的项目、章节和正文模式");
}

function assertCurrentRevision(client: QueryClient, chapter: Readonly<ChapterResource>): void {
  for (const entry of client
    .getQueryCache()
    .findAll({ queryKey: qk.chapterRoot(chapter.id.toLowerCase()) })) {
    const accepted = committedReads.get(entry);
    if (
      accepted &&
      entry.state.data === accepted.chapter &&
      accepted.chapter.project_id.toLowerCase() === chapter.project_id.toLowerCase() &&
      // 云端草稿正常保存不推进主版本。两个读取模式都不能把已见的草稿版本回退。
      (accepted.chapter.revision > chapter.revision ||
        accepted.chapter.draft_revision > chapter.draft_revision)
    )
      throw new ChapterReadBehindError("章节读取早于已知版本，请重新读取");
  }
}

function chapterDetailOptions(
  client: QueryClient,
  chapterId: string,
  includeContent: boolean,
  source: "view" | "operation"
) {
  const key = qk.chapter(chapterId, includeContent);
  const cached = () => client.getQueryCache().find({ queryKey: key, exact: true });
  // 审核观察期由元数据调度器独占可见性刷新。正文也要检查同章当前的元数据 Query，
  // 但不继承它的交接权限；请求结束或条目换代后两种模式都恢复默认刷新。
  const canAutoRefresh = () => {
    const metadata = client.getQueryCache().find({ queryKey: qk.chapter(chapterId, false), exact: true });
    return !metadata || allowAutomaticRefetch(metadata);
  };
  return {
    ...createChapterDetailQueryOptions(chapterId, includeContent, async (request, context) => {
      if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
      const query = cached();
      const generation = query === undefined ? undefined : queryInvalidationGeneration(client, query);
      if (query === undefined || generation === undefined)
        throw new ChapterDetailContractError("章节读取缺少可验证的查询身份");
      // 取消会恢复原数据和 success 状态。旧正文还可保留展示，命令授权必须等新读取真正提交。
      const previous = committedReads.get(query);
      if (previous) previous.superseded = true;
      // 页面在原代次重试时，上一轮写后刷新的截止信号已经结束。只限时这次元数据 GET，
      // 不取消其它观察者接手的新读取，也不缩短后续新一轮结算的等待窗口。
      const recovering =
        source === "view" &&
        !includeContent &&
        (previous?.timeoutGeneration === generation || previous?.temporaryFailureGeneration === generation);
      const chapter = recovering
        ? await withQueryReadTimeout(context.signal, (signal) =>
            waitForOperation(fetchChapterDetail(request, { ...context, signal }), signal)
          )
        : await fetchChapterDetail(request, context);
      context.signal.throwIfAborted();
      if (isRetiredSessionQueryClient(client) || cached() !== query)
        throw new ChapterDetailContractError("章节查询已被替换，请重新读取");
      if (queryInvalidationGeneration(client, query) !== generation)
        throw new UncommittedQueryError("章节读取期间已失效，请重新读取");
      let expected = generation;
      if (!allowAutomaticRefetch(query)) {
        assertCurrentRevision(client, chapter);
        expected = await invalidateOnChapterHandoff(client, query, chapter, generation);
        context.signal.throwIfAborted();
      }
      pendingReads.set(chapter, { client, query, generation: expected, chapter });
      return chapter;
    }),
    enabled: () => !isRetiredSessionQueryClient(client),
    retryOnMount: () => !includeContent || canRetryChapterBody(client, chapterId),
    refetchOnMount: () =>
      !includeContent || cached()?.state.status !== "error" || canRetryChapterBody(client, chapterId),
    refetchOnWindowFocus: canAutoRefresh,
    refetchOnReconnect: canAutoRefresh,
    structuralSharing(_previous: unknown, next: unknown): unknown {
      const proof = next !== null && typeof next === "object" ? pendingReads.get(next) : undefined;
      const query = cached();
      // queryFn 返回到缓存提交之间也可能发生失效或 Query 替换。
      if (
        proof === undefined ||
        query === undefined ||
        proof.client !== client ||
        proof.query !== query ||
        isRetiredSessionQueryClient(client)
      )
        throw new ChapterDetailContractError("章节提交缓存时已失效，请重新读取");
      pendingReads.delete(proof.chapter);
      if (queryInvalidationGeneration(client, query) !== proof.generation)
        throw new UncommittedQueryError("章节提交缓存时已失效，请重新读取");
      assertCurrentRevision(client, proof.chapter);
      // 同一 Query 连续成功时，后一次读取可以先于 React 接纳前一次结果。
      // 仅延续挂载资格，不把新响应提前交给编辑器。确定失败已删除上一份证明。
      const previous = committedReads.get(query);
      const continuity =
        previous?.chapter.project_id.toLowerCase() === proof.chapter.project_id.toLowerCase()
          ? previous.continuity
          : Symbol();
      committedReads.set(query, { ...proof, continuity });
      return next;
    }
  };
}

/** 观察可以保留取消后恢复的上次结果，命令还要求它是最后一轮已提交的读取。 */
export function readCurrentChapterDetail(
  client: QueryClient,
  route: ChapterRoute,
  includeContent: boolean,
  purpose: "observe" | "command" = "observe"
): Readonly<ChapterResource> | undefined {
  assertDetailRoute(route.projectId, route.chapterId, includeContent);
  if (isRetiredSessionQueryClient(client)) return undefined;
  const query = client
    .getQueryCache()
    .find({ queryKey: qk.chapter(route.chapterId, includeContent), exact: true });
  if (query?.state.status !== "success" || query.state.fetchStatus !== "idle" || query.state.isInvalidated)
    return undefined;
  const proof = committedReads.get(query);
  if (
    proof?.client !== client ||
    proof.query !== query ||
    (purpose === "command" && proof.superseded) ||
    proof.generation !== queryInvalidationGeneration(client, query) ||
    proof.chapter !== query.state.data
  )
    return undefined;
  if (proof.chapter.project_id.toLowerCase() !== route.projectId)
    throw new ChapterProjectMismatchError("章节不属于当前项目");
  return proof.chapter;
}

/** 旧正文不能授权写入，但它已证明的版本矛盾不能因重读挂起或临时失败而消失。 */
export function hasConflictingChapterBody(client: QueryClient, chapter: Readonly<ChapterResource>): boolean {
  const query = client
    .getQueryCache()
    .find({ queryKey: qk.chapter(chapter.id.toLowerCase(), true), exact: true });
  const body = query && committedReads.get(query)?.chapter;
  if (!body || body !== query.state.data) return false;
  return (
    body.project_id.toLowerCase() !== chapter.project_id.toLowerCase() ||
    body.revision > chapter.revision ||
    (body.revision === chapter.revision && body.git_ref !== chapter.git_ref)
  );
}

/** 对账和结算必须见到本轮真实提交的 GET。复用详情的查询配置，不以先前的 15 秒缓存替代重读。 */
export async function readFreshChapterDetail(
  client: QueryClient,
  route: ChapterRoute,
  includeContent: boolean,
  signal: AbortSignal,
  mode: "refresh" | "once" = "refresh",
  traceId?: string
): Promise<Readonly<ChapterResource>> {
  const { projectId, chapterId } = route;
  assertDetailRoute(projectId, chapterId, includeContent);
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  const options = chapterDetailOptions(client, chapterId, includeContent, "operation");
  const exact = { queryKey: options.queryKey, exact: true };
  await client.cancelQueries(exact);
  const chapter = await readCommittedQuery(client, options.queryKey, () =>
    readWithQuerySignal(
      client,
      exact,
      signal,
      () => {
        const request = client.defaultQueryOptions({
          ...options,
          // 单读须当场结算，不能挂起到网络恢复后再发。
          ...(mode === "once" ? { retry: false, networkMode: "always" as const } : {})
        });
        // 系统时钟回拨后 dataUpdatedAt 落在未来，staleTime=0 仍可能命中旧值。
        // 跟随 QueryObserver.refetch 直接刷新本条 Query，保留客户端策略与 #239 的提交证明。
        return client.getQueryCache().build(client, request).fetch(request);
      },
      traceId
    )
  );
  signal.throwIfAborted();
  if (readCurrentChapterDetail(client, { projectId, chapterId }, includeContent, "command") !== chapter)
    throw new UncommittedQueryError("章节读取结果已被替换，请重新读取");
  return chapter;
}

/** 只观察其它槽位已提交的正文，不发起读取。提示可用性与批准写操作的核验分开。 */
export function useAvailableChapterBody(route: ChapterRoute): Readonly<ChapterResource> | undefined {
  const client = useQueryClient();
  const hash = hashKey(qk.chapter(route.chapterId, true));
  const subscribe = useCallback(
    (listener: () => void) =>
      client.getQueryCache().subscribe((event) => {
        if (event.query.queryHash === hash && (event.type === "updated" || event.type === "removed"))
          listener();
      }),
    [client, hash]
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      try {
        return readCurrentChapterDetail(client, route, true);
      } catch (error) {
        if (error instanceof ChapterProjectMismatchError) return undefined;
        throw error;
      }
    },
    () => undefined
  );
}

export function useChapterDetail(
  projectId: string,
  chapterId: string,
  includeContent: boolean
): ChapterDetailQueryResult {
  const client = useQueryClient();
  assertDetailRoute(projectId, chapterId, includeContent);
  const options = useMemo(
    () => chapterDetailOptions(client, chapterId, includeContent, "view"),
    [client, chapterId, includeContent]
  );
  const key = options.queryKey;
  const query: RawQuery = useQuery(options);
  const hash = hashKey(key);
  // Query observer 不一定把“失效但未重读”视为已使用字段变化；订阅 Query 身份和失效代次本身。
  const subscribeCache = useCallback(
    (listener: () => void) =>
      client.getQueryCache().subscribe((event) => {
        if (event.query.queryHash !== hash) return;
        // 取消会回滚到失效但没有 error 的状态。只能保住同一代次中本视图已接受的快照。
        if (
          event.type === "updated" &&
          event.action.type === "setState" &&
          event.query.state.fetchStatus === "idle" &&
          event.query.state.isInvalidated &&
          isTimedOutRefresh(client, event.query)
        ) {
          const proof = committedReads.get(event.query);
          const generation = queryInvalidationGeneration(client, event.query);
          if (proof && proof.chapter === event.query.state.data && generation !== undefined)
            proof.timeoutGeneration = generation;
        }
        // React 可能把连续的 404 和 503 合成一次渲染。必须在确定性错误提交时
        // 撤销旧数据的证明，不能等界面观察到某个中间状态。
        if (event.type === "updated" && event.action.type === "error") {
          const proof = committedReads.get(event.query);
          const generation = queryInvalidationGeneration(client, event.query);
          if (proof && generation !== undefined && isTemporaryChapterReadFailure(event.action.error)) {
            if (event.action.error instanceof QueryReadTimeoutError) proof.timeoutGeneration = generation;
            else delete proof.timeoutGeneration;
            proof.temporaryFailureGeneration = generation;
          } else committedReads.delete(event.query);
        }
        // 移除必须同步撤销。useQuery 会在下一次渲染中构建替代条目，随后 readEntry 即可读到；
        // 不能在该次构建的 added 通知中再次触发 React 更新。
        if (event.type === "removed") {
          committedReads.delete(event.query);
          listener();
        }
      }),
    [client, hash]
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
  const subscribeGeneration = useCallback(
    (listener: () => void) => subscribeQueryInvalidations(client, listener),
    [client]
  );
  const generation = useSyncExternalStore(subscribeGeneration, readGeneration, () => undefined);
  const proof = entry && committedReads.get(entry);
  const projection = useMemo(() => {
    if (query.data === undefined) return { chapter: null, error: null };
    try {
      if (proof?.client !== client || proof.query !== entry || proof.chapter !== query.data)
        throw new ChapterDetailContractError("章节缓存缺少当前读取的有效证明");
      const chapter = validateChapterDetail(query.data, {
        chapter_id: chapterId,
        include_content: includeContent ? "true" : "false"
      });
      if (chapter.project_id.toLowerCase() !== projectId)
        return {
          chapter: null,
          error: new ChapterProjectMismatchError("章节不属于当前项目")
        };
      // 校验后的快照只随原始数据或身份变化；单纯代次变化不能重置下游 effect。
      // 展示与控制器必须能以同一冻结对象核对读取身份。再次校验只作检查，
      // 不能让新解析的副本切断相同内容的两次 GET 之间的区别。
      return { chapter: proof.chapter, error: null, continuity: proof.continuity };
    } catch (error: unknown) {
      return {
        chapter: null,
        error:
          error instanceof ChapterDetailContractError
            ? error
            : new ChapterDetailContractError("章节详情不可验证")
      };
    }
  }, [chapterId, client, entry, includeContent, projectId, proof, query.data]);
  const retired = isRetiredSessionQueryClient(client);
  const waiting = query.fetchStatus !== "idle";
  const isPending = retired || query.isPending || waiting;
  const error = isPending
    ? null
    : (query.error ??
      projection.error ??
      (entry?.state.isInvalidated || !proof || proof.generation !== generation
        ? new ChapterDetailContractError("章节详情已失效，请重新读取")
        : null));
  const isSuccess = !isPending && error === null && projection.chapter !== null;
  // 只保留本视图已提交过的槽位。新挂载不能用旧缓存启动 effect，确定失败、身份切换、
  // 缓存移除或不伴随重读的失效都会结束保留期。
  const [accepted, setAccepted] = useState<{ chapter: Readonly<ChapterResource>; continuity: symbol }>();
  const timedOut = generation !== undefined && proof?.timeoutGeneration === generation;
  const retainedChapter =
    !retired &&
    proof !== undefined &&
    projection.chapter !== null &&
    accepted?.continuity === proof.continuity &&
    (waiting ||
      timedOut ||
      (isTemporaryChapterReadFailure(query.error) && proof.temporaryFailureGeneration === generation))
      ? accepted.chapter
      : null;
  const nextAccepted = isSuccess ? projection : retainedChapter ? accepted : undefined;
  useLayoutEffect(() => {
    setAccepted(nextAccepted);
  }, [nextAccepted]);
  useLayoutEffect(
    () => () => {
      setAccepted(undefined);
    },
    []
  );
  const refresh = useViewRefetch(client, projectId, key, query.refetch);
  const refetch = useCallback(
    async (settings?: RefetchOptions): Promise<void> => {
      await refresh(settings);
    },
    [refresh]
  );
  // 审核交接会失效两种详情，但不会修改同一 Git 提交的正文。只取经身份与模式校验的成功响应，
  // 不保留读取失败、会话退出或条目被替换时的数据，也不改变当前版本与交互授权的判定。
  const body = projection.chapter;
  const publishedVersion =
    includeContent && !retired && query.isSuccess && body?.git_ref && body.content_markdown !== undefined
      ? { gitRef: body.git_ref, markdown: body.content_markdown }
      : null;
  return {
    publishedVersion,
    chapter: isSuccess ? projection.chapter : null,
    retainedChapter,
    refreshTimedOut: timedOut && !waiting && retainedChapter !== null,
    error,
    status: isPending ? "pending" : isSuccess ? "success" : "error",
    fetchStatus: query.fetchStatus,
    isPending,
    isError: !isPending && !isSuccess,
    isSuccess,
    isFetching: query.isFetching,
    refetch
  };
}
