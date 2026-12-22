/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为历史列表、版本正文和有向差异提供同一条不可变时间线。
 */

import type {
  ChapterVersionResource,
  ChapterVersionContentResource,
  ChapterDiffResource
} from "@narrative-maestro/shared";
import { CHAPTER, OTHER, TASK, SHA } from "./writer-fixture.ts";

export const BASE = "b".repeat(40);
export const OLDER = "c".repeat(40);
export const CURSOR = "下一页 /+?&= %";
export const latest = {
  chapter_id: CHAPTER,
  sha: SHA,
  author_user_id: OTHER,
  created_at: "2026-12-13T17:23:45Z",
  source: "revert",
  message: "恢复渡口"
} satisfies ChapterVersionResource;
export const revision = {
  ...latest,
  sha: BASE,
  source: "author",
  created_at: "2026-12-13T17:23:03Z",
  message: "灯下初见"
} satisfies ChapterVersionResource;
export const initial = {
  ...latest,
  sha: OLDER,
  source: "writer",
  author_user_id: null,
  created_at: "2026-12-13T17:22:45Z",
  message: "雨夜初稿"
} satisfies ChapterVersionResource;

export function historyReply(
  data: unknown = [latest, revision],
  cursor: string | null = null,
  next: string | null = null,
  change: Record<string, unknown> = {}
): Response {
  return Response.json({
    data,
    page: { cursor, next_cursor: next, limit: 20, has_more: next !== null, ...change },
    meta: { request_id: OTHER, trace_id: TASK }
  });
}
export function versionBody(item: ChapterVersionResource = latest): ChapterVersionContentResource {
  return { ...item, content_markdown: "正文 · " + item.message + "\r\n" };
}
export function difference(base = BASE, head = SHA, truncated = false): ChapterDiffResource {
  return {
    chapter_id: CHAPTER,
    base_sha: base,
    head_sha: head,
    diff_unified: "--- " + base + "\n+++ " + head + "\n@@ -1,1 +1,1 @@\n-灯\n+舟\n",
    stats: { added_lines: 31, removed_lines: 17 },
    diff_truncated: truncated
  };
}

export function delayedVersion(): { promise: Promise<Response>; resolve: (value: Response) => void } {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
