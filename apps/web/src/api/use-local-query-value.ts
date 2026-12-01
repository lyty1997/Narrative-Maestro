"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：订阅仅由本地写入的 session 缓存，条目被移除重建后继续接收当前值。
 */

import { QueryObserver, skipToken, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "./session-query-client.ts";

/** 本地条目没有 queryFn；只保活实际存在的条目，禁止 retired client 重建缓存。 */
export function useLocalQueryValue<T>(queryKey: QueryKey, fallback: T): T {
  const client = useQueryClient();
  const cache = client.getQueryCache();
  const hash = client.defaultQueryOptions({ queryKey }).queryHash;
  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      let observer: QueryObserver<T> | undefined;
      let release: (() => void) | undefined;
      let binding = false;
      let active = true;
      // QueryCache 通知可同步退休 owner 或替换条目；每次通知后都要重新读取。
      const live = (): boolean => active && !isRetiredSessionQueryClient(client);
      const boundObserver = (): QueryObserver<T> | undefined => observer;
      const unbind = (): void => {
        const previous = release;
        release = undefined;
        observer = undefined;
        previous?.();
      };
      const bind = (): void => {
        if (!live() || binding) return;
        const current = cache.get(hash);
        if (!current || observer?.getCurrentQuery() === current) return;
        const stillCurrent = (): boolean => live() && cache.get(hash) === current;
        binding = true;
        let failed = false;
        try {
          unbind();
          if (!stillCurrent()) return;
          const candidate = new QueryObserver<T>(client, { queryKey, queryFn: skipToken, enabled: false });
          if (!stillCurrent()) {
            candidate.destroy();
            return;
          }
          observer = candidate;
          let unsubscribeObserver: () => void;
          try {
            unsubscribeObserver = candidate.subscribe(listener);
          } catch (error: unknown) {
            if (boundObserver() === candidate) observer = undefined;
            candidate.destroy();
            throw error;
          }
          if (!stillCurrent() || boundObserver() !== candidate) {
            if (boundObserver() === candidate) observer = undefined;
            unsubscribeObserver();
          } else release = unsubscribeObserver;
        } catch (error: unknown) {
          failed = true;
          throw error;
        } finally {
          binding = false;
          if (!failed && live() && cache.get(hash) && boundObserver()?.getCurrentQuery() !== cache.get(hash))
            bind();
        }
      };
      const unsubscribe = cache.subscribe((event) => {
        if (!active || isRetiredSessionQueryClient(client) || event.query.queryHash !== hash) return;
        if (event.type === "removed" && observer?.getCurrentQuery() === event.query) unbind();
        if (event.type === "added" || event.type === "removed" || event.type === "updated") bind();
        listener();
      });
      const unsubscribeRetirement = subscribeSessionQueryClientRetirement(client, () => {
        active = false;
        unsubscribe();
        unbind();
      });
      bind();
      return () => {
        active = false;
        unsubscribeRetirement();
        unsubscribe();
        unbind();
      };
    },
    [cache, client, hash, queryKey]
  );
  const getSnapshot = useCallback(
    (): T =>
      isRetiredSessionQueryClient(client) ? fallback : (client.getQueryData<T>(queryKey) ?? fallback),
    [client, fallback, queryKey]
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => fallback);
}
