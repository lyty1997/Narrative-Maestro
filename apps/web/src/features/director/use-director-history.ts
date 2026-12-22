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
import { useEffect, useInsertionEffect, useLayoutEffect, useMemo, useState } from "react";

import { qk } from "../../api/query-keys.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { queuedQueryRequests, registerBeforeQueryCreation } from "../../api/queued-query-requests.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useLocalQueryValue } from "../../api/use-local-query-value.ts";
import { DIRECTOR_HISTORY_PAGE_SIZE, fetchDirectorMessagesPage, type DirectorHistoryPage } from "./api.ts";
import { DirectorHistory, DirectorHistoryIntegrityError, recordDirectorPageCursor } from "./history.ts";
import {
  directorTurnMessageEvidence,
  EMPTY_DIRECTOR_MESSAGE_EVIDENCE,
  releaseDirectorMessageEvidence
} from "./history-evidence.ts";
import { DirectorMessageIndex } from "./message-index.ts";
import type { DirectorTurnSnapshot } from "./turn-controller.ts";

type HistoryPages = InfiniteData<DirectorHistoryPage, string | null>;
type HistoryKey = ReturnType<typeof qk.directorMessages | typeof qk.directorWorkspaceMessages>;
type ProjectionMode = boolean | "workspace";
function historyKey(projectId: string, mode: ProjectionMode) {
  return mode === "workspace" ? qk.directorWorkspaceMessages(projectId) : qk.directorMessages(projectId);
}
const operationContext = createQueryOperationContextOwner();
const cursorsByFetch = new WeakMap<AbortSignal, Set<string | null>>();

async function fetchHistoryPage(
  mode: ProjectionMode,
  { client, queryKey, pageParam, signal }: QueryFunctionContext<HistoryKey, string | null>
): Promise<DirectorHistoryPage> {
  signal.throwIfAborted();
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
    operationContext(signal),
    undefined,
    mode === true,
    mode === "workspace"
  );
  recordDirectorPageCursor(seen, page);
  return page;
}

type Projection = DirectorHistory | DirectorHistoryIntegrityError;
function historyProjector(workspace: boolean) {
  const projections = new WeakMap<HistoryPages, Projection>();
  return (data: HistoryPages): Projection => {
    const known = projections.get(data);
    if (known !== undefined) return known;
    let result: Projection;
    try {
      result = new DirectorHistory(data, [], false, workspace);
    } catch (error) {
      if (!(error instanceof DirectorHistoryIntegrityError)) throw error;
      result = error;
    }
    projections.set(data, result);
    return result;
  };
}
const plainHistory = historyProjector(false);
const workspaceHistory = historyProjector(true);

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
interface PendingCommand {
  kind: HistoryCommand;
  promise: Promise<void>;
  finish: () => void;
  waitingFor?: Promise<unknown>;
  resumeAfterSubscribe?: () => void;
}
type HistoryObserver = InfiniteQueryObserver<
  DirectorHistoryPage,
  Error,
  Projection,
  HistoryKey,
  string | null
>;
interface CommandOwner {
  observer?: HistoryObserver;
  layoutReady?: boolean;
  layoutLease?: "acquiring" | (() => void);
  pending: Set<PendingCommand>;
}

function releaseLayoutObserver(current: CommandOwner): void {
  const release = current.layoutLease;
  delete current.layoutLease;
  if (typeof release === "function") release();
}

function disposeObserver(current: CommandOwner): void {
  const observer = current.observer;
  delete current.observer;
  releaseLayoutObserver(current);
  observer?.destroy();
}

function createHistoryScope(client: QueryClient, canonicalProjectId: string, mode: ProjectionMode) {
  const queryKey = historyKey(canonicalProjectId, mode);
  const projectHistory = mode === "workspace" ? workspaceHistory : plainHistory;
  const cache = client.getQueryCache();
  const { queryHash } = client.defaultQueryOptions({ queryKey });
  const cachedQuery = () => cache.get<DirectorHistoryPage, Error, HistoryPages, HistoryKey>(queryHash);
  const options = infiniteQueryOptions({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: (context: QueryFunctionContext<HistoryKey, string | null>) => fetchHistoryPage(mode, context),
    getNextPageParam: (page) => page.next_cursor,
    select: projectHistory
  });
  let owner: CommandOwner = { pending: new Set() };
  let committed = false;
  let dataObserver: NonNullable<ReturnType<typeof cachedQuery>>["observers"][number] | undefined;

  function commit(): () => void {
    // 仅标记已提交的 scope。子布局可先登记命令，真正卸载后的旧回调不能再取得 observer。
    committed = true;
    return () => {
      committed = false;
    };
  }

  function retainLayoutObserver(current: CommandOwner): void {
    if (current.observer) {
      if (current.layoutReady && dataObserver && current.observer.getCurrentQuery() !== cachedQuery()) {
        // 交接后命令 observer 无订阅。更新条目只会重建或绑定查询，GET 由队列决定。
        releaseLayoutObserver(current);
        current.observer.setOptions(options);
      }
      return;
    }
    if (current.layoutLease) return;
    if (!cachedQuery() && (current.layoutReady === false || current.pending.size === 0)) return;
    // 构造和登记 observer 都会同步通知缓存监听器，重入的命令使用同一 owner。
    current.layoutLease = "acquiring";
    let observer: HistoryObserver;
    try {
      observer = new InfiniteQueryObserver(client, options);
    } finally {
      delete current.layoutLease;
    }
    const query = observer.getCurrentQuery();
    if (
      !committed ||
      owner !== current ||
      cachedQuery() !== query ||
      (!current.layoutReady && current.pending.size === 0)
    ) {
      observer.destroy();
      return;
    }
    current.observer = observer;
    queuedQueryRequests(cache, query);
    current.layoutLease = () => {
      query.removeObserver(observer);
    };
    // 只保活到数据订阅接手。直接登记不会另行启动挂载刷新或定时器。
    query.addObserver(observer);
  }

  function enqueue(kind: HistoryCommand): Promise<void> {
    if (!committed || isRetiredSessionQueryClient(client)) return Promise.resolve();
    const current = owner;
    const existing = cachedQuery();
    if (!existing && current.layoutReady === false) return Promise.resolve();
    const active = existing && queuedQueryRequests(cache, existing).active();
    // 同一次 GET 的调用共用等待。前置刷新也有独立身份，它的失败不能提前结束后来登记的翻页。
    for (const pending of current.pending) {
      if (pending.kind === kind && (!pending.waitingFor || pending.waitingFor === active?.promise)) {
        return pending.promise;
      }
    }
    let unregister: (() => void) | undefined;
    let resolve!: () => void;
    let reject!: (cause: unknown) => void;
    const promise = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    function finish(): void {
      if (!current.pending.delete(command)) return;
      unregister?.();
      command.resumeAfterSubscribe?.();
      resolve();
    }
    function fail(error: unknown): void {
      reject(error);
      finish();
    }

    const run = async (): Promise<void> => {
      try {
        if (!existing) {
          // 先登记意图，再重建被 GC 或显式移除的条目。同步 added 通知可以取消本次命令。
          unregister = registerBeforeQueryCreation(cache, queryHash, finish);
          retainLayoutObserver(current);
          unregister();
        }
        const query = existing ?? current.observer?.getCurrentQuery();
        if (!query || cachedQuery() !== query || !current.pending.has(command)) return;
        const requests = queuedQueryRequests(cache, query);
        requests.commands.add(finish);
        unregister = () => {
          requests.commands.delete(finish);
        };
        const reader = dataObserver;
        const replacing = current.layoutReady && reader && reader.getCurrentQuery() !== query;
        if (replacing) {
          // 先把真实数据订阅移到新条目。切换 observer 时的自动刷新会绕过命令的取消与方向判定。
          const original = reader.options;
          let moving = true;
          try {
            reader.setOptions({
              ...original,
              enabled: (entry) =>
                !moving &&
                (typeof original.enabled === "function"
                  ? original.enabled(entry)
                  : (original.enabled ?? true))
            });
          } finally {
            moving = false;
            // 先恢复原 enabled 的取值，再还原 options；同一条目不会因重新启用而自动发请求。
            if (reader === dataObserver && current.layoutReady && cachedQuery() === query) {
              reader.setOptions(original);
              reader.onQueryUpdate();
            }
          }
        }
        // 父布局前只有共享在途请求才需要临时保活；空闲命令等待布局，可避免隐藏视图续租缓存。
        if (
          requests.commands.has(finish) &&
          cachedQuery() === query &&
          (current.layoutReady || (requests.active() && query.getObserversCount() > 0))
        )
          retainLayoutObserver(current);
        // 子布局可先登记并持有请求。父布局在本次同步提交中确认 owner 后才执行命令。
        if (!existing || !current.layoutReady || !current.observer) await Promise.resolve();
        while (
          requests.commands.has(finish) &&
          current.layoutReady &&
          current.observer &&
          cachedQuery() === query
        ) {
          delete command.waitingFor;
          // 同批另一项目的回滚可以先发起此命令，等待本项目已选中的旧请求退出后再读取游标、加入或发起 GET。
          const cancelling = requests.pendingCancellation();
          if (cancelling) {
            await Promise.allSettled([cancelling]);
            continue;
          }
          let request = requests.active();
          if (!request) {
            // 数据 observer 在订阅时才决定首屏是否刷新。布局可登记命令或加入在途请求，空闲时等它接手再发 GET。
            if (!dataObserver) {
              await new Promise<void>((resume) => {
                command.resumeAfterSubscribe = resume;
              });
              delete command.resumeAfterSubscribe;
              continue;
            }
            const data = query.state.data;
            const fetchHead = kind === "refetch" || (replacing && data === undefined);
            // 在途刷新可能修复投影或生成新游标。只有即将发起翻页时才判断能否继续。
            if (
              !fetchHead &&
              (data?.pages.at(-1)?.next_cursor == null || !(projectHistory(data) instanceof DirectorHistory))
            ) {
              return;
            }
            const started = fetchHead
              ? current.observer.refetch({ cancelRefetch: false })
              : current.observer.fetchNextPage({ cancelRefetch: false });
            void started.catch(fail);
            request = requests.active();
            if (!request || !requests.commands.has(finish)) return;
          }
          const matches = kind === (request.direction === "forward" ? "loadOlder" : "refetch");
          command.waitingFor = request.promise;
          try {
            // 视图离开可以结束自己的等待，即使另一订阅仍在使用暂停的网络请求。
            await Promise.race([request.promise, promise]);
          } catch (error) {
            // TanStack 静默取消被接管的请求。显式取消已同步移除命令，只有存活的命令能进入下一轮。
            if (error instanceof CancelledError) {
              const next = requests.active();
              if (error.silent && next && next.promise !== request.promise) continue;
              return;
            }
            if (kind === "loadOlder") return;
          }
          if (matches) return;
        }
      } catch (error) {
        reject(error);
      } finally {
        // 无游标等同步终态也要立即移出队列，同栈接手的新请求才能登记自己的命令。
        finish();
      }
    };

    const command: PendingCommand = { kind, promise, finish };
    current.pending.add(command);
    void run().then(() => {
      // 隐藏的布局可能不会接手。等取消流程退出后再释放临时 observer，释放通知可同步启动另一次请求。
      if (!current.layoutReady && current.pending.size === 0 && current.observer) disposeObserver(current);
    });
    return promise;
  }

  function mount(): () => void {
    const current = owner;
    current.layoutReady = true;
    retainLayoutObserver(current);
    // Suspense 可断开 layout 而保留 passive 数据订阅，重新显示时不会再次运行 handOff。
    if (dataObserver && dataObserver.getCurrentQuery() === cachedQuery()) releaseLayoutObserver(current);
    return () => {
      current.layoutReady = false;
      owner = { layoutReady: false, pending: new Set() };
      for (const command of current.pending) command.finish();
      disposeObserver(current);
    };
  }

  function handOff(entry: ReturnType<typeof cachedQuery>, refetch: HistoryObserver["refetch"]): () => void {
    // 恢复布局可能已重建查询；同步移除也可能让数据订阅暂留在渲染时的旧条目。
    const findReader = (query: typeof entry) =>
      query?.observers.find((observer) => observer.getCurrentResult().refetch === refetch);
    dataObserver = findReader(cachedQuery()) ?? findReader(entry);
    releaseLayoutObserver(owner);
    for (const command of owner.pending) {
      if (dataObserver) command.resumeAfterSubscribe?.();
      else command.finish();
    }
    return () => {
      dataObserver = undefined;
    };
  }

  return {
    options,
    cachedQuery,
    commit,
    mount,
    handOff,
    loadOlder: () => enqueue("loadOlder"),
    refetch: () => enqueue("refetch")
  };
}

export function useDirectorHistory(
  canonicalProjectId: string,
  turnSnapshot?: DirectorTurnSnapshot,
  mode: ProjectionMode = false
): DirectorHistoryQuery {
  const client = useQueryClient();
  const [layoutGeneration, setLayoutGeneration] = useState(0);
  useLayoutEffect(() => {
    // StrictMode 同次提交重放时仍使用已渲染的代。真正断开时排入下一代，保证 memo 子树也会更新命令引用。
    setLayoutGeneration(layoutGeneration);
    return () => {
      setLayoutGeneration(layoutGeneration + 1);
    };
  }, [layoutGeneration]);
  const scope = useMemo(
    () => createHistoryScope(client, canonicalProjectId, mode),
    [client, canonicalProjectId, mode, layoutGeneration]
  );
  const query = useInfiniteQuery(scope.options);
  const evidenceKey = useMemo(() => qk.directorMessageEvidence(canonicalProjectId), [canonicalProjectId]);
  const evidence = useLocalQueryValue(evidenceKey, EMPTY_DIRECTOR_MESSAGE_EVIDENCE);
  const handoffKey = useMemo(() => qk.directorPendingTurn(canonicalProjectId), [canonicalProjectId]);
  const handoff = useLocalQueryValue<DirectorTurnSnapshot | undefined>(handoffKey, undefined);
  const turnEvidence = useMemo(
    () => [...directorTurnMessageEvidence(handoff), ...directorTurnMessageEvidence(turnSnapshot)],
    [handoff, turnSnapshot]
  );
  useInsertionEffect(scope.commit, [scope]);
  useLayoutEffect(scope.mount, [scope]);
  const entry = scope.cachedQuery();
  const { refetch } = query;
  useEffect(() => scope.handOff(entry, refetch), [scope, entry, refetch]);

  // 投影只描述这份缓存是否可展示。独立保留请求错误，让消费者能按最新的 404 / 网络错误处理。
  const rawProjection = query.data;
  const projection = useMemo(() => {
    if ((!evidence.length && !turnEvidence.length) || rawProjection instanceof DirectorHistoryIntegrityError)
      return rawProjection;
    const data = client.getQueryData<HistoryPages>(historyKey(canonicalProjectId, mode));
    try {
      const extra = new DirectorMessageIndex(evidence).merge(turnEvidence).messages;
      return new DirectorHistory(
        data ?? { pages: [], pageParams: [] },
        extra,
        data === undefined,
        mode === "workspace"
      );
    } catch (error: unknown) {
      if (error instanceof DirectorHistoryIntegrityError) return error;
      throw error;
    }
  }, [canonicalProjectId, client, mode, evidence, rawProjection, turnEvidence]);
  useEffect(() => {
    try {
      releaseDirectorMessageEvidence(client, canonicalProjectId, mode === "workspace");
    } catch (error: unknown) {
      // 投影继续报告坏缓存；不能在 effect 中把冲突证据静默删除。
      if (!(error instanceof DirectorHistoryIntegrityError)) throw error;
    }
  }, [canonicalProjectId, client, mode, evidence, rawProjection]);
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
