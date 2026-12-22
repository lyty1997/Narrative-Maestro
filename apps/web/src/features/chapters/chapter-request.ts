/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：识别章节访问失效，将缓存提交和直接请求的错误交给当前章节页面。
 */

import { hashKey, matchQuery, type QueryClient } from "@tanstack/react-query";
import { ApiClientContractError, ApiError } from "../../api/client.ts";
import { chapterReadPrefixes, isChapterRuleKey, qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { ChapterDetailContractError, ChapterProjectMismatchError } from "./detail-api.ts";
import {
  isTemporaryChapterReadFailure,
  readCurrentChapterDetail,
  type ChapterRoute
} from "./use-chapter-detail.ts";

/** 临时读取错误、版本缺失及 CSRF 失败都不能证明章节撤权。 */
export function lostChapterAccess(error: unknown): boolean {
  if (isTemporaryChapterReadFailure(error)) return false;
  return (
    error instanceof ChapterProjectMismatchError ||
    error instanceof ChapterDetailContractError ||
    (error instanceof ApiError &&
      (error.errorCode === "chapter.not_found" || error.errorCode === "project.not_found"))
  );
}

/** 直接检查提交事件，避免 React 合并后续刷新而漏掉第一次失效。 */
export function observeChapterQueries(
  client: QueryClient,
  route: ChapterRoute,
  revoke: (reason: "missing" | "unverified" | "invalid_metadata") => void
): () => void {
  const metadata = hashKey(qk.chapter(route.chapterId, false));
  const body = hashKey(qk.chapter(route.chapterId, true));
  const related = [
    ...chapterReadPrefixes(route.chapterId),
    qk.rulesRoot(route.projectId),
    qk.outlineTree(route.projectId),
    qk.project(route.projectId)
  ];
  return client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const key = event.query.queryHash;
    if (event.action.type === "error") {
      const error: unknown = event.action.error;
      if (isChapterRuleKey(event.query.queryKey) && !isChapterRuleKey(event.query.queryKey, route.chapterId))
        return;
      if (key !== metadata && key !== body) {
        if (lostChapterAccess(error) && related.some((queryKey) => matchQuery({ queryKey }, event.query)))
          revoke("unverified");
      } else if (lostChapterAccess(error)) {
        revoke(
          key === metadata && error instanceof ApiError && error.errorCode === "chapter.not_found"
            ? "missing"
            : "unverified"
        );
      } else if (error instanceof ApiClientContractError && !isTemporaryChapterReadFailure(error)) {
        revoke(key === metadata ? "invalid_metadata" : "unverified");
      }
    } else if (event.action.type === "success" && (key === metadata || key === body)) {
      try {
        readCurrentChapterDetail(client, route, key === body);
      } catch (error) {
        if (!lostChapterAccess(error)) throw error;
        revoke(key === metadata ? "missing" : "unverified");
      }
    }
  });
}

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
