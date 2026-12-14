/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把未进入查询缓存的请求错误交还给发起时仍在查看本章的页面。
 */

import type { QueryClient } from "@tanstack/react-query";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";

interface Reader {
  readonly chapterId: string;
  readonly notify: (error: unknown) => void;
}

const readers = new WeakMap<QueryClient, Set<Reader>>();

export function observeChapterRequests(
  client: QueryClient,
  chapterId: string,
  notify: Reader["notify"]
): () => void {
  const current = readers.get(client) ?? new Set<Reader>();
  const reader = { chapterId, notify };
  current.add(reader);
  readers.set(client, current);
  return () => {
    current.delete(reader);
  };
}

/** 草稿 GET、决定和回退不一定触发详情重读。一次响应不能撤下接手后的新视图。 */
export function captureChapterFailure(client: QueryClient, chapterId: string): Reader["notify"] {
  const current = readers.get(client);
  const started = [...(current ?? [])].filter((r) => r.chapterId === chapterId);
  return (error) => {
    if (isRetiredSessionQueryClient(client)) return;
    for (const reader of started) {
      if (current?.has(reader)) reader.notify(error);
    }
  };
}
