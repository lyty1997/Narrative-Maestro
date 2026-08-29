/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 QueryClient stale/gc/retry defaults、mutation 零重试与 session cache 清理。
 */

import { MutationObserver } from "@tanstack/query-core";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../../apps/web/src/api/client.ts";
import {
  clearSessionQueryCache,
  invalidateChapterDraft,
  removeChapterDraft
} from "../../apps/web/src/api/query-cache.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import {
  QUERY_GC_TIME_MS,
  QUERY_STALE_TIME_MS,
  QueryPolicyContractError,
  createAppQueryClient,
  shouldRetryQuery,
  staleTimeForQueryKey
} from "../../apps/web/src/api/query-policy.ts";

const PROJECT_ID = "018f0000-0000-7000-8000-000000000011";
const CHAPTER_ID = "018f0000-0000-7000-8000-000000000012";
const REQUEST_ID = "018f0000-0000-7000-8000-000000000013";
const TRACE_ID = "018f0000-0000-7000-8000-000000000014";

describe("QueryClient cache policy", () => {
  it("按资源族设置 staleTime，sha content immutable，prefix-only/unknown key fail loud", () => {
    expect(staleTimeForQueryKey(qk.authMe)).toBe(QUERY_STALE_TIME_MS.authMe);
    expect(staleTimeForQueryKey(qk.projects())).toBe(QUERY_STALE_TIME_MS.projectList);
    expect(staleTimeForQueryKey(qk.project(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.projectDetail);
    expect(staleTimeForQueryKey(qk.directorMessages(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.directorMessages);
    expect(staleTimeForQueryKey(qk.outlineTree(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.outlineTree);
    expect(staleTimeForQueryKey(qk.rules(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.ruleList);
    expect(staleTimeForQueryKey(qk.chapters(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.chapterList);
    expect(staleTimeForQueryKey(qk.chapter(CHAPTER_ID, false))).toBe(QUERY_STALE_TIME_MS.chapterDetail);
    expect(staleTimeForQueryKey(qk.chapterDraft(CHAPTER_ID))).toBe(QUERY_STALE_TIME_MS.chapterDraft);
    expect(staleTimeForQueryKey(qk.chapterVersions(CHAPTER_ID))).toBe(QUERY_STALE_TIME_MS.chapterVersions);
    expect(staleTimeForQueryKey(qk.chapterVersionContent(CHAPTER_ID, "abcdef0"))).toBe(
      Number.POSITIVE_INFINITY
    );
    expect(staleTimeForQueryKey(qk.chapterDiff(CHAPTER_ID, "abcdef0", "1234567"))).toBe(
      QUERY_STALE_TIME_MS.chapterDiff
    );

    expect(() => staleTimeForQueryKey(qk.rulesRoot(PROJECT_ID))).toThrow(
      expect.objectContaining({ reason: "prefix_only_query_key" })
    );
    expect(() => staleTimeForQueryKey(["tenant", "data"])).toThrow(QueryPolicyContractError);
  });

  it("L2 draft 使用有界内存 gc，remove/logout 不留下 cache", () => {
    const client = createAppQueryClient();
    const draftKey = qk.chapterDraft(CHAPTER_ID);
    const projectKey = qk.project(PROJECT_ID);
    const draftDefaults = client.defaultQueryOptions({ queryKey: draftKey });
    expect(draftDefaults.gcTime).toBe(QUERY_GC_TIME_MS);
    expect(Number.isFinite(draftDefaults.gcTime)).toBe(true);

    client.setQueryData(draftKey, { draft_content_temp: "草稿" });
    client.setQueryData(projectKey, { title: "项目" });
    removeChapterDraft(client, CHAPTER_ID);
    expect(client.getQueryData(draftKey)).toBeUndefined();
    expect(client.getQueryData(projectKey)).toEqual({ title: "项目" });

    client.setQueryData(draftKey, { draft_content_temp: "新草稿" });
    clearSessionQueryCache(client);
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });

  it("revert-style draft invalidation 保留 L2 字节，等待权威 refetch", async () => {
    const client = createAppQueryClient();
    const draftKey = qk.chapterDraft(CHAPTER_ID);
    const draft = { draft_content_temp: "逐字保留的草稿", draft_revision: 4 };
    client.setQueryData(draftKey, draft);

    await invalidateChapterDraft(client, CHAPTER_ID);

    expect(client.getQueryData(draftKey)).toEqual(draft);
    expect(client.getQueryState(draftKey)?.isInvalidated).toBe(true);
    client.clear();
  });
});

describe("retry ownership", () => {
  it("纯 fetch TypeError 最多自动 retry 1 次", async () => {
    const client = createAppQueryClient();
    const key = qk.project(PROJECT_ID);
    client.setQueryDefaults(key, { retryDelay: 0 });
    const queryFn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce("ok");

    await expect(client.query({ queryKey: key, queryFn })).resolves.toBe("ok");
    expect(queryFn).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it("任意 ApiError、普通 Error 与 AbortError 均零自动 retry", async () => {
    expect(shouldRetryQuery(0, new Error("contract failed"))).toBe(false);
    expect(shouldRetryQuery(0, new DOMException("aborted", "AbortError"))).toBe(false);

    const client = createAppQueryClient();
    const apiError = new ApiError({
      errorCode: "auth.session_expired",
      params: {},
      httpStatus: 401,
      requestId: REQUEST_ID,
      traceId: TRACE_ID
    });
    const queryFn = vi.fn(async (): Promise<never> => Promise.reject(apiError));

    await expect(client.query({ queryKey: qk.project(PROJECT_ID), queryFn })).rejects.toBe(apiError);
    expect(queryFn).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it("mutation 全局 retry:false，失败只调用一次", async () => {
    const client = createAppQueryClient();
    const mutationFn = vi.fn(async (): Promise<never> => Promise.reject(new TypeError("network")));
    const observer = new MutationObserver(client, { mutationFn });

    await expect(observer.mutate(undefined)).rejects.toThrow("network");
    expect(mutationFn).toHaveBeenCalledTimes(1);
    client.clear();
  });
});
