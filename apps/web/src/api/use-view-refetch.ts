"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把资源重读命令限定在发出它的项目、完整查询和视图挂载周期内。
 */
import type { QueryClient, QueryKey, RefetchOptions } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";

import { waitForOperation } from "./operation-utils.ts";
import { isRetiredSessionQueryClient } from "./session-query-client.ts";

export type ViewRefetch = (settings?: RefetchOptions) => Promise<{ readonly isSuccess: boolean }>;

export function useLayoutGeneration(): number {
  const [generation, setGeneration] = useState(0);
  useLayoutEffect(() => {
    // StrictMode 同次提交立即重放布局。Activity 真正隐藏后再显示时才换命令引用。
    setGeneration(generation);
    return () => {
      setGeneration(generation + 1);
    };
  }, [generation]);
  return generation;
}

/** Observer.refetch 会随参数变化改读别的 key。调用方只等完成，数据必须走视图自身的投影校验。 */
export function useViewRefetch(
  client: QueryClient,
  projectId: string,
  key: QueryKey,
  refresh: ViewRefetch,
  precedingRead?: (settings?: RefetchOptions) => Promise<unknown> | undefined
): ViewRefetch {
  const generation = useLayoutGeneration();
  const view = useMemo(() => {
    let lifetime: AbortController | undefined;
    let connected = false;
    let connect!: () => void;
    const ready = new Promise<void>((resolve) => {
      connect = resolve;
    });
    return {
      mount: () => {
        const controller = new AbortController();
        lifetime = controller;
        return () => {
          lifetime = undefined;
          controller.abort();
        };
      },
      subscribe: () => {
        connected = true;
        connect();
      },
      refetch: async (settings?: RefetchOptions): Promise<{ readonly isSuccess: boolean }> => {
        // 子组件的布局可先发命令。等本次提交确认挂载并由 useQuery 切好 observer。
        if (!lifetime) await Promise.resolve();
        const signal = lifetime?.signal;
        if (!signal || isRetiredSessionQueryClient(client))
          throw new DOMException("读取视图已切换", "AbortError");
        try {
          if (!connected) await waitForOperation(ready, signal);
          const pending = precedingRead?.(settings);
          if (pending) await waitForOperation(pending, signal);
          signal.throwIfAborted();
          if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
          const result = await waitForOperation(refresh(settings), signal);
          return { isSuccess: !signal.aborted && !isRetiredSessionQueryClient(client) && result.isSuccess };
        } catch (error) {
          // 离开视图只释放自己的等待。共享请求仍由 TanStack 的最后一个观察者负责。
          if (!signal.aborted || settings?.throwOnError) throw error;
          return { isSuccess: false };
        }
      }
    };
  }, [client, projectId, key, refresh, precedingRead, generation]);
  useLayoutEffect(view.mount, [view]);
  useEffect(view.subscribe, [view]);
  return view.refetch;
}
