"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让列表视图及其命令订阅同一游标查询，按在途请求合并翻页。
 */
import {
  InfiniteQueryObserver,
  notifyManager,
  useQueryClient,
  type InfiniteData,
  type InfiniteQueryObserverOptions,
  type InfiniteQueryObserverResult,
  type Query,
  type QueryKey
} from "@tanstack/react-query";
import {
  useCallback,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore
} from "react";

import { waitForOperation } from "./operation-utils.ts";
import { queuedQueryRequests, registerBeforeQueryCreation } from "./queued-query-requests.ts";
import type { CursorPage } from "./query-options.ts";
import { queryInvalidationGeneration, subscribeQueryInvalidations } from "./query-policy.ts";
import { isRetiredSessionQueryClient } from "./session-query-client.ts";

type PageAccess = "next" | "refresh" | "stop";
type CursorObserverResult<Rows> = InfiniteQueryObserverResult<Rows>;

export function useCursorList<Page extends CursorPage, Rows, Key extends QueryKey>(
  options: InfiniteQueryObserverOptions<Page, Error, Rows, Key, string | null>,
  pageAccess?: (query: Query<Page, Error, InfiniteData<Page, string | null>, Key>) => PageAccess
): {
  query: CursorObserverResult<Rows>;
  current: () => boolean;
  loadMore: () => Promise<void>;
  refetch: CursorObserverResult<Rows>["refetch"];
} {
  const client = useQueryClient();
  const subscribeInvalidations = useCallback(
    (listener: () => void) => subscribeQueryInvalidations(client, listener),
    [client]
  );
  const readInvalidationGeneration = useCallback(() => {
    const entry = client.getQueryCache().find({ queryKey: options.queryKey, exact: true });
    return entry === undefined ? undefined : queryInvalidationGeneration(client, entry);
  }, [client, options.queryKey]);
  useSyncExternalStore(subscribeInvalidations, readInvalidationGeneration, () => undefined);
  const [layoutGeneration, setLayoutGeneration] = useState(0);
  useLayoutEffect(() => {
    // 同次提交内 StrictMode 会立即重放布局。真正隐藏后再显示时才换命令引用。
    setLayoutGeneration(layoutGeneration);
    return () => {
      setLayoutGeneration(layoutGeneration + 1);
    };
  }, [layoutGeneration]);
  const owner = useMemo(() => {
    const reader = new InfiniteQueryObserver(client, options);
    const cache = client.getQueryCache();
    const hash = reader.getCurrentQuery().queryHash;
    const cached = () => cache.get<Page, Error, InfiniteData<Page, string | null>, Key>(hash);
    let view = new AbortController();
    let committed = false;
    let mounted = false;
    let subscribed = false;
    let ready: Promise<void> | undefined;
    let resume: (() => void) | undefined;
    const available = (): boolean => committed && !isRetiredSessionQueryClient(client);
    const current = (): boolean => mounted && available();
    interface Load {
      waitingFor?: Promise<unknown>;
      done?: Promise<void>;
    }
    let loading: Load | undefined;

    // 子布局可以先登记命令。同步提交结束后仍未连接布局的视图已隐藏，不能等待未来的重新显示。
    async function waitForSubscription(signal: AbortSignal): Promise<void> {
      if (!mounted) await Promise.resolve();
      if (signal.aborted || !current() || subscribed) return;
      ready ??= new Promise<void>((resolve) => {
        resume = resolve;
      });
      await waitForOperation(ready, signal);
    }

    function rebind(): void {
      const entry = cached();
      if (!current() || !entry || entry === reader.getCurrentQuery()) return;
      // 切换条目时 setOptions 会自动读空缓存。沿用 Director 的交接方式，恢复 enabled
      // 的原值后再恢复选项，避免 TanStack 把交接当作一次从禁用到启用的刷新。
      const { enabled } = reader.options;
      let moving = true;
      try {
        reader.setOptions({
          ...options,
          enabled: (query) => !moving && (typeof enabled === "function" ? enabled(query) : (enabled ?? true))
        });
      } finally {
        moving = false;
        if (current() && cached() === entry) reader.setOptions(options);
      }
    }

    function loadMore(): Promise<void> {
      const entry = cached();
      if (!entry || !available()) return Promise.resolve();
      const requests = queuedQueryRequests(cache, entry);
      const request = requests.active()?.promise;
      if (loading?.done && (!subscribed || (request && loading.waitingFor === request))) return loading.done;
      const command = new AbortController();
      const signal = AbortSignal.any([view.signal, command.signal]);
      const load: Load = {};
      const cancel = (): void => {
        if (loading === load) loading = undefined;
        command.abort();
      };
      requests.commands.add(cancel);
      loading = load;
      const advance = async (): Promise<void> => {
        // 先登记为可取消命令，再等 observer 决定是否刷新首页。
        if (!mounted || !subscribed) await waitForSubscription(signal);
        while (!signal.aborted && current() && cached() === entry) {
          const cancelling = requests.pendingCancellation();
          if (cancelling) {
            await waitForOperation(Promise.allSettled([cancelling]), signal);
            continue;
          }
          const active = requests.active();
          let forward = active?.direction === "forward";
          if (!active) {
            if (entry.state.data?.pages.at(-1)?.next_cursor == null) return;
            const access = pageAccess?.(entry) ?? "next";
            if (access === "stop") return;
            forward = access === "next";
          }
          // 另一视图可以在刷新成功通知中接手翻页。用实际请求方向加入等待，每次醒来重新取游标。
          const read = forward
            ? reader.fetchNextPage({ cancelRefetch: false })
            : reader.refetch({ cancelRefetch: false });
          if (entry.promise) load.waitingFor = entry.promise;
          const result = await waitForOperation(read, signal);
          if (forward || result.isError) return;
          if (entry.state.fetchStatus === "idle" && pageAccess?.(entry) === "refresh") return;
        }
      };
      load.done = advance()
        .catch((error: unknown) => {
          if (!signal.aborted) throw error;
        })
        .finally(() => {
          requests.commands.delete(cancel);
          if (loading === load) loading = undefined;
        });
      return load.done;
    }

    const refetch: CursorObserverResult<Rows>["refetch"] = async (settings) => {
      if (!available()) throw new DOMException("列表视图已切换", "AbortError");
      const attaching = !mounted || !subscribed;
      let signal = view.signal;
      try {
        if (attaching || !cached()) {
          // added 和 observerAdded 通知都可以同步取消命令，构建与实际读取之间必须再检查一次。
          const command = new AbortController();
          signal = AbortSignal.any([signal, command.signal]);
          const unregister = registerBeforeQueryCreation(cache, hash, () => {
            command.abort();
          });
          try {
            if (attaching) await waitForSubscription(signal);
            signal.throwIfAborted();
            if (!current()) throw new DOMException("列表视图已切换", "AbortError");
            const entry = cached() ?? cache.build(client, reader.options);
            signal.throwIfAborted();
            if (!current() || cached() !== entry) throw new DOMException("列表刷新已取消", "AbortError");
          } finally {
            unregister();
          }
        }
        const request = reader.refetch(attaching ? { cancelRefetch: false, ...settings } : settings);
        return await waitForOperation(request, signal);
      } catch (error) {
        if (signal.aborted && !settings?.throwOnError) return reader.getCurrentResult();
        throw error;
      }
    };
    function disconnect(): void {
      if (!mounted) return;
      mounted = false;
      const active = view;
      view = new AbortController();
      loading = undefined;
      ready = undefined;
      resume = undefined;
      active.abort();
    }

    return {
      current,
      refetch,
      loadMore,
      commit: () => {
        committed = true;
        return () => {
          committed = false;
        };
      },
      layout: () => {
        mounted = true;
        // 同项目替换时，旧视图可能在新数据订阅前离开。只保活现有请求，挂载读取仍交由 subscribe。
        const entry = cached();
        if (entry?.promise && !subscribed && current()) entry.addObserver(reader);
        return () => {
          disconnect();
          if (!subscribed) entry?.removeObserver(reader);
        };
      },
      subscribe: (listener: () => void) => {
        // 相同筛选的另一消费者也能重建条目。仅在新条目已经存在时移交订阅。
        const stop = cache.subscribe((event) => {
          if (event.type === "added" && event.query.queryHash === hash) rebind();
        });
        if (current() && cached() !== reader.getCurrentQuery()) reader.setOptions(options);
        const unsubscribe = reader.subscribe(notifyManager.batchCalls(listener));
        reader.updateResult();
        subscribed = true;
        resume?.();
        ready = undefined;
        resume = undefined;
        return () => {
          subscribed = false;
          disconnect();
          stop();
          unsubscribe();
        };
      },
      snapshot: () => reader.getCurrentResult()
    };
  }, [client, options, pageAccess, layoutGeneration]);
  useInsertionEffect(owner.commit, [owner]);
  useLayoutEffect(owner.layout, [owner]);
  const query = useSyncExternalStore(owner.subscribe, owner.snapshot, owner.snapshot);
  return { query, current: owner.current, refetch: owner.refetch, loadMore: owner.loadMore };
}
