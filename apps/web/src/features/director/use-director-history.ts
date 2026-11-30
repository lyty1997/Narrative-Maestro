"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将项目级 Director 游标查询映射为只读历史，向消费者暴露分页进度与原始错误。
 */

import {
  CancelledError,
  infiniteQueryOptions,
  InfiniteQueryObserver,
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type QueryFunctionContext
} from "@tanstack/react-query";
import { useLayoutEffect, useMemo } from "react";

import { qk } from "../../api/query-keys.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { DIRECTOR_HISTORY_PAGE_SIZE, fetchDirectorMessagesPage, type DirectorHistoryPage } from "./api.ts";
import { DirectorHistory, DirectorHistoryIntegrityError, recordDirectorPageCursor } from "./history.ts";

type HistoryPages = InfiniteData<DirectorHistoryPage, string | null>;
type HistoryKey = ReturnType<typeof qk.directorMessages>;
const operationContext = createQueryOperationContextOwner();
const cursorsByFetch = new WeakMap<AbortSignal, Set<string | null>>();

async function fetchHistoryPage({
  client,
  queryKey,
  pageParam,
  signal
}: QueryFunctionContext<HistoryKey, string | null>): Promise<DirectorHistoryPage> {
  // 同一次刷新按新首屏重建游标链；独立翻页则从已提交的 pageParams 接续。网络重试共用本次 signal。
  let seen = cursorsByFetch.get(signal);
  if (seen === undefined) {
    seen = new Set(pageParam === null ? [] : client.getQueryData<HistoryPages>(queryKey)?.pageParams);
    cursorsByFetch.set(signal, seen);
  }
  const page = await fetchDirectorMessagesPage(
    {
      project_id: queryKey[2],
      limit: DIRECTOR_HISTORY_PAGE_SIZE,
      ...(pageParam === null ? {} : { cursor: pageParam })
    },
    operationContext(signal)
  );
  recordDirectorPageCursor(seen, page);
  return page;
}

type Projection = DirectorHistory | DirectorHistoryIntegrityError;
const projections = new WeakMap<HistoryPages, Projection>();

function projectHistory(data: HistoryPages): Projection {
  const known = projections.get(data);
  if (known !== undefined) return known;
  let result: Projection;
  try {
    result = new DirectorHistory(data);
  } catch (error) {
    if (!(error instanceof DirectorHistoryIntegrityError)) throw error;
    result = error;
  }
  projections.set(data, result);
  return result;
}

export interface DirectorHistoryQuery {
  readonly history: DirectorHistory | undefined;
  readonly error: Error | null;
  readonly hasNextPage: boolean;
  readonly isPending: boolean;
  readonly isFetching: boolean;
  readonly isFetchingNextPage: boolean;
  readonly loadOlder: () => Promise<void>;
  readonly refetch: () => Promise<void>;
}

type HistoryCommand = "refetch" | "loadOlder";
type HistoryObserver = InfiniteQueryObserver<
  DirectorHistoryPage,
  Error,
  Projection,
  HistoryKey,
  string | null
>;
interface CommandOwner {
  observer?: HistoryObserver;
  pending: Map<HistoryCommand, Promise<void>>;
}

function createHistoryScope(client: QueryClient, canonicalProjectId: string) {
  const queryKey = qk.directorMessages(canonicalProjectId);
  const options = infiniteQueryOptions({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: fetchHistoryPage,
    getNextPageParam: (page) => page.next_cursor,
    select: projectHistory
  });
  let owner: CommandOwner = { pending: new Map() };
  let confirmMount!: () => void;
  const firstMount = new Promise<void>((resolve) => {
    confirmMount = resolve;
  });

  async function run(current: CommandOwner, kind: HistoryCommand): Promise<void> {
    const cache = client.getQueryCache();
    const query = cache.find<DirectorHistoryPage, Error, HistoryPages>({ queryKey });
    if (!query) return;
    const activeFetch = () => {
      const request = query.promise;
      if (query.state.fetchStatus === "idle" || request === undefined) return;
      const direction: HistoryCommand =
        query.state.fetchMeta?.fetchMore?.direction === "forward" ? "loadOlder" : "refetch";
      return { request, direction };
    };

    // 子组件的布局 effect 可先于父组件。保留调用时在途的请求，即使它在本次提交中被取消。
    let flight = activeFetch();
    if (!current.observer) await firstMount;
    const observer = current.observer;
    if (!observer) return;
    const start = () =>
      kind === "loadOlder"
        ? observer.fetchNextPage({ cancelRefetch: false })
        : observer.refetch({ cancelRefetch: false });
    while (owner === current && cache.get(query.queryHash) === query) {
      const { data, fetchStatus } = query.state;
      if (
        kind === "loadOlder" &&
        (data?.pages.at(-1)?.next_cursor == null || !(projectHistory(data) instanceof DirectorHistory))
      )
        return;

      const started = !flight && fetchStatus === "idle" ? start() : undefined;
      if (!flight) {
        // QueryCache 同步发布 fetch 时，TanStack 尚未登记本次请求的 Promise。
        if (query.promise === undefined) await Promise.resolve();
        flight = activeFetch();
        if (!flight) return;
      }
      const { request, direction } = flight;
      flight = undefined;
      try {
        // observer 会把取消映射成旧缓存或后继请求；原始请求的拒绝才保留这一次取消的身份。
        await Promise.all([request, started]);
      } catch (error) {
        if (error instanceof CancelledError && (!error.silent || error.revert)) return;
        flight = activeFetch();
        if (flight && flight.request !== request) continue;
        // 翻页失败时，已排队的显式刷新仍可从首页恢复。刷新失败则保留原始错误并停止翻页。
        if (!(error instanceof CancelledError) && kind === "refetch" && direction === "loadOlder") continue;
        return;
      }
      if (direction === kind) {
        // 前一请求的 success 通知中可同步开启同向请求。此时 fetch 通知暂时还能读到前一 Promise。
        flight = activeFetch();
        if (flight?.direction !== kind || flight.request === request) return;
      }
    }
  }

  function enqueue(kind: HistoryCommand): Promise<void> {
    const current = owner;
    const pending = current.pending.get(kind);
    if (pending) return pending;
    // 先发布命令 Promise 再同步发起 I/O，缓存监听器重入和同一调用栈内的 cancelQueries 都能看到本次操作。
    let resolveCommand!: (work: Promise<void>) => void;
    const operation = new Promise<void>((resolve) => {
      resolveCommand = resolve;
    }).finally(() => {
      current.pending.delete(kind);
    });
    current.pending.set(kind, operation);
    resolveCommand(run(current, kind));
    return operation;
  }

  function mount(): () => void {
    const current = owner;
    const observer = new InfiniteQueryObserver(client, options);
    current.observer = observer;
    confirmMount();
    return () => {
      delete current.observer;
      owner = { pending: new Map() };
      observer.destroy();
    };
  }

  return { options, mount, loadOlder: () => enqueue("loadOlder"), refetch: () => enqueue("refetch") };
}

export function useDirectorHistory(canonicalProjectId: string): DirectorHistoryQuery {
  const client = useQueryClient();
  const scope = useMemo(() => createHistoryScope(client, canonicalProjectId), [client, canonicalProjectId]);
  const query = useInfiniteQuery(scope.options);
  useLayoutEffect(scope.mount, [scope]);

  // 投影只描述这份缓存是否可展示。独立保留请求错误，让消费者能按最新的 404 / 网络错误处理。
  const projection = query.data;
  const damaged = projection instanceof DirectorHistoryIntegrityError;
  return {
    history: damaged ? undefined : projection,
    error: query.error ?? (damaged ? projection : null),
    hasNextPage: query.hasNextPage && !damaged,
    isPending: query.isPending,
    isFetching: query.isFetching,
    isFetchingNextPage: query.isFetchingNextPage,
    loadOlder: scope.loadOlder,
    refetch: scope.refetch
  };
}
