/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 M1 query key、cursor 请求重建、prefix invalidation 与 Chapter cache 隔离。
 */

import { InfiniteQueryObserver, hashKey, partialMatchKey } from "@tanstack/query-core";
import { describe, expect, it, vi } from "vitest";

import {
  invalidateChapterDetails,
  invalidateChapterVersionList,
  invalidateRuleLists
} from "../../apps/web/src/api/query-cache.ts";
import { QueryKeyContractError, canonicalizeRuleListFilters, qk } from "../../apps/web/src/api/query-keys.ts";
import {
  CHAPTER_LIST_PAGE_SIZE,
  PROJECT_LIST_PAGE_SIZE,
  QueryInputContractError,
  RULE_LIST_PAGE_SIZE,
  chapterDetailRequestFromQueryKey,
  chapterListPageRequestFromContext,
  createRuleListInfiniteQueryOptions,
  projectListPageRequestFromContext,
  ruleListPageRequestFromContext,
  type CursorPage,
  type QueryOperationContext
} from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { ApiPreResponseNetworkError } from "../../apps/web/src/api/transport-errors.ts";

const PROJECT_A = "018f0000-0000-7000-8000-000000000001";
const PROJECT_B = "018f0000-0000-7000-8000-000000000002";
const CHAPTER_A = "018f0000-0000-7000-8000-000000000003";
const CHAPTER_B = "018f0000-0000-7000-8000-000000000004";
const VOLUME_A = "018f0000-0000-7000-8000-000000000005";
const VOLUME_B = "018f0000-0000-7000-8000-000000000006";
const QUERY_TRACE_INITIAL = "018f0000-0000-7000-8000-000000000007";
const QUERY_TRACE_LOAD_MORE = "018f0000-0000-7000-8000-000000000008";
const QUERY_TRACE_REFETCH = "018f0000-0000-7000-8000-000000000009";

interface TestPage extends CursorPage {
  readonly rows: readonly string[];
}

describe("qk identity factory", () => {
  it("为所有 M1 资源生成稳定且不含 tenant 的 golden key", () => {
    const keys = {
      authMe: qk.authMe,
      projects: qk.projects(),
      project: qk.project(PROJECT_A),
      directorMessages: qk.directorMessages(PROJECT_A),
      directorWorkspaceMessages: qk.directorWorkspaceMessages(PROJECT_A),
      directorInput: qk.directorInput(PROJECT_A),
      directorChapterInput: qk.directorChapterInput(PROJECT_A, CHAPTER_A),
      outlineTree: qk.outlineTree(PROJECT_A),
      rules: qk.rules(PROJECT_A),
      chapterRule: qk.chapterRule(PROJECT_A, CHAPTER_A),
      chapters: qk.chapters(PROJECT_A),
      chapterMetadata: qk.chapter(CHAPTER_A, false),
      chapterContent: qk.chapter(CHAPTER_A, true),
      draft: qk.chapterDraft(CHAPTER_A),
      versions: qk.chapterVersions(CHAPTER_A),
      versionContent: qk.chapterVersionContent(CHAPTER_A, "abcdef0"),
      diff: qk.chapterDiff(CHAPTER_A, "abcdef0", "1234567")
    };

    expect(keys).toEqual({
      authMe: ["auth", "me"],
      projects: ["projects", "list"],
      project: ["projects", "detail", PROJECT_A],
      directorMessages: ["director", "messages", PROJECT_A],
      directorWorkspaceMessages: ["director", "workspace-messages", PROJECT_A],
      directorInput: ["director", "input", PROJECT_A],
      directorChapterInput: ["director", "input", PROJECT_A, CHAPTER_A],
      outlineTree: ["outline", "tree", PROJECT_A],
      rules: ["rules", "list", PROJECT_A, { chapter_number: null, volume_id: null }],
      chapterRule: ["rules", "list", PROJECT_A, "chapter", CHAPTER_A],
      chapters: ["chapters", "list", PROJECT_A],
      chapterMetadata: ["chapters", "detail", CHAPTER_A, { include_content: false }],
      chapterContent: ["chapters", "detail", CHAPTER_A, { include_content: true }],
      draft: ["chapters", "draft", CHAPTER_A],
      versions: ["chapters", "versions", CHAPTER_A],
      versionContent: ["chapters", "versions", CHAPTER_A, "abcdef0"],
      diff: ["chapters", "diff", CHAPTER_A, "abcdef0", "1234567"]
    });
    expect(JSON.stringify(keys)).not.toContain("tenant");
  });

  it("Rule 四种 filter 组合隔离，省略/undefined 规范等价", () => {
    const none = qk.rules(PROJECT_A);
    const explicitUndefined = qk.rules(PROJECT_A, {
      chapter_number: undefined,
      volume_id: undefined
    });
    const chapter = qk.rules(PROJECT_A, { chapter_number: 7 });
    const volume = qk.rules(PROJECT_A, { volume_id: VOLUME_A });
    const both = qk.rules(PROJECT_A, { chapter_number: 7, volume_id: VOLUME_A });

    expect(hashKey(none)).toBe(hashKey(explicitUndefined));
    expect(hashKey(none)).toBe(hashKey(qk.rules(PROJECT_A, { chapter_number: null, volume_id: null })));
    expect(new Set([none, chapter, volume, both].map((key) => hashKey(key))).size).toBe(4);
    expect(hashKey(qk.rules(PROJECT_B, { chapter_number: 7, volume_id: VOLUME_A }))).not.toBe(hashKey(both));
    expect(hashKey(qk.rules(PROJECT_A, { chapter_number: 8, volume_id: VOLUME_A }))).not.toBe(hashKey(both));
    expect(hashKey(qk.rules(PROJECT_A, { chapter_number: 7, volume_id: VOLUME_B }))).not.toBe(hashKey(both));
  });

  it("非法 Rule filter 与缺失 Chapter includeContent 在建 query 前 fail loud", () => {
    expect(() => canonicalizeRuleListFilters({ chapter_number: 0 })).toThrow(
      expect.objectContaining({ name: "QueryKeyContractError", reason: "invalid_rule_filters" })
    );
    expect(() => canonicalizeRuleListFilters({ volume_id: "not-a-uuid" })).toThrow(QueryKeyContractError);

    const unsafeChapter = qk.chapter as unknown as (
      chapterId: string,
      includeContent?: boolean
    ) => readonly unknown[];
    expect(() => unsafeChapter(CHAPTER_A)).toThrow(
      expect.objectContaining({ reason: "missing_chapter_content_mode" })
    );
  });

  it("Rule 与 Chapter root 只 prefix-match 本项目/本章节的完整 key", () => {
    expect(partialMatchKey(qk.rules(PROJECT_A, { chapter_number: 1 }), qk.rulesRoot(PROJECT_A))).toBe(true);
    expect(partialMatchKey(qk.rules(PROJECT_B), qk.rulesRoot(PROJECT_A))).toBe(false);
    expect(partialMatchKey(qk.chapter(CHAPTER_A, false), qk.chapterRoot(CHAPTER_A))).toBe(true);
    expect(partialMatchKey(qk.chapter(CHAPTER_A, true), qk.chapterRoot(CHAPTER_A))).toBe(true);
    expect(partialMatchKey(qk.chapter(CHAPTER_B, true), qk.chapterRoot(CHAPTER_A))).toBe(false);
  });
});

describe("cursor input → key/pageParam/request", () => {
  it("固定 list limit，null cursor 与 null Rule filters 都从 HTTP request 省略", () => {
    expect(projectListPageRequestFromContext({ queryKey: qk.projects(), pageParam: null })).toEqual({
      limit: PROJECT_LIST_PAGE_SIZE
    });
    expect(chapterListPageRequestFromContext({ queryKey: qk.chapters(PROJECT_A), pageParam: null })).toEqual({
      project_id: PROJECT_A,
      limit: CHAPTER_LIST_PAGE_SIZE
    });
    expect(ruleListPageRequestFromContext({ queryKey: qk.rules(PROJECT_A), pageParam: null })).toEqual({
      project_id: PROJECT_A,
      limit: RULE_LIST_PAGE_SIZE
    });
  });

  it("Rule queryFn 只从完整 queryKey + pageParam 重建 filter/cursor request", () => {
    const key = qk.rules(PROJECT_A, { chapter_number: 9, volume_id: VOLUME_A });
    expect(ruleListPageRequestFromContext({ queryKey: key, pageParam: "opaque-cursor" })).toEqual({
      project_id: PROJECT_A,
      chapter_number: 9,
      volume_id: VOLUME_A,
      limit: 20,
      cursor: "opaque-cursor"
    });
    expect(() =>
      ruleListPageRequestFromContext({
        queryKey: qk.rulesRoot(PROJECT_A) as unknown as ReturnType<typeof qk.rules>,
        pageParam: null
      })
    ).toThrow(QueryInputContractError);
  });

  it("真实 infinite observer 把 cursor 放入 pageParams，filter change 从 null 新 key 开始", async () => {
    const requests: ReturnType<typeof ruleListPageRequestFromContext>[] = [];
    const fetchPage = vi.fn((request: ReturnType<typeof ruleListPageRequestFromContext>) => {
      requests.push(request);
      return Promise.resolve(
        request.cursor === undefined
          ? { rows: ["first"], next_cursor: "cursor-2" }
          : { rows: ["second"], next_cursor: null }
      );
    });
    const client = createAppQueryClient();
    const firstOptions = createRuleListInfiniteQueryOptions<TestPage>(
      PROJECT_A,
      { chapter_number: 1 },
      fetchPage
    );
    const observer = new InfiniteQueryObserver(client, firstOptions);

    await observer.refetch();
    await observer.fetchNextPage();

    expect(observer.getCurrentResult().data).toEqual({
      pages: [
        { rows: ["first"], next_cursor: "cursor-2" },
        { rows: ["second"], next_cursor: null }
      ],
      pageParams: [null, "cursor-2"]
    });
    expect(requests).toEqual([
      { project_id: PROJECT_A, chapter_number: 1, limit: 20 },
      { project_id: PROJECT_A, chapter_number: 1, limit: 20, cursor: "cursor-2" }
    ]);

    const changed = createRuleListInfiniteQueryOptions<TestPage>(PROJECT_A, { chapter_number: 2 }, fetchPage);
    expect(changed.initialPageParam).toBeNull();
    expect(changed.queryKey).not.toEqual(firstOptions.queryKey);
    expect(client.getQueryData(changed.queryKey)).toBeUndefined();
    expect(Object.hasOwn(changed, "placeholderData")).toBe(false);
    client.clear();
  });

  it("同一 infinite Query.fetch 在 retry/多页间复用 trace，新 operation 换 trace", async () => {
    const traceSequence = [QUERY_TRACE_INITIAL, QUERY_TRACE_LOAD_MORE, QUERY_TRACE_REFETCH] as const;
    let nextTraceIndex = 0;
    const createTraceId = vi.fn((): string => {
      const traceId = traceSequence[nextTraceIndex];
      nextTraceIndex += 1;
      if (traceId === undefined) throw new Error("query trace factory 被额外调用");
      return traceId;
    });
    const records: {
      readonly context: QueryOperationContext;
      readonly request: ReturnType<typeof ruleListPageRequestFromContext>;
    }[] = [];
    let failFirstForwardAttempt = true;
    const fetchPage = vi.fn(
      (
        request: ReturnType<typeof ruleListPageRequestFromContext>,
        context: QueryOperationContext
      ): Promise<TestPage> => {
        records.push({ context, request });
        if (request.cursor === "cursor-2" && failFirstForwardAttempt) {
          failFirstForwardAttempt = false;
          return Promise.reject(new ApiPreResponseNetworkError(new TypeError("load-more response 前断网")));
        }
        return Promise.resolve(
          request.cursor === undefined
            ? { rows: ["first"], next_cursor: "cursor-2" }
            : { rows: ["second"], next_cursor: null }
        );
      }
    );
    const client = createAppQueryClient("browser");
    const options = createRuleListInfiniteQueryOptions<TestPage>(
      PROJECT_A,
      { chapter_number: 1 },
      fetchPage,
      createTraceId
    );
    const observer = new InfiniteQueryObserver(client, { ...options, retryDelay: 0 });

    await observer.refetch();
    const initialRecord = records[0];
    if (initialRecord === undefined) throw new Error("initial query 未记录 operation context");
    expect(initialRecord.context.traceId).toBe(QUERY_TRACE_INITIAL);
    expect(Object.isFrozen(initialRecord.context)).toBe(true);

    const loadMoreStart = records.length;
    await observer.fetchNextPage();
    const loadMoreRecords = records.slice(loadMoreStart);
    expect(loadMoreRecords).toHaveLength(2);
    expect(loadMoreRecords.map((record) => record.request.cursor)).toEqual(["cursor-2", "cursor-2"]);
    expect(loadMoreRecords.map((record) => record.context.traceId)).toEqual([
      QUERY_TRACE_LOAD_MORE,
      QUERY_TRACE_LOAD_MORE
    ]);
    expect(loadMoreRecords[0]?.context).toBe(loadMoreRecords[1]?.context);
    expect(loadMoreRecords[0]?.context).not.toBe(initialRecord.context);

    const refetchStart = records.length;
    await observer.refetch();
    const refetchRecords = records.slice(refetchStart);
    expect(refetchRecords.map((record) => record.request.cursor)).toEqual([undefined, "cursor-2"]);
    expect(refetchRecords.map((record) => record.context.traceId)).toEqual([
      QUERY_TRACE_REFETCH,
      QUERY_TRACE_REFETCH
    ]);
    expect(refetchRecords[0]?.context).toBe(refetchRecords[1]?.context);
    expect(refetchRecords[0]?.context).not.toBe(loadMoreRecords[0]?.context);
    expect(createTraceId).toHaveBeenCalledTimes(3);

    observer.destroy();
    client.clear();
  });

  it("非法 filter 不创建 query，也不调用 page fetcher", () => {
    const fetchPage = vi.fn((): Promise<TestPage> => Promise.resolve({ rows: [], next_cursor: null }));
    expect(() => createRuleListInfiniteQueryOptions(PROJECT_A, { chapter_number: -1 }, fetchPage)).toThrow(
      QueryKeyContractError
    );
    expect(fetchPage).not.toHaveBeenCalled();
  });
});

describe("cache isolation and invalidation", () => {
  it("metadata-only refetch 不覆盖或清空 include-content cache", async () => {
    const client = createAppQueryClient();
    const content = { content_markdown: "权威正文", revision: 3 };
    client.setQueryData(qk.chapter(CHAPTER_A, true), content);

    await expect(
      client.query({
        queryKey: qk.chapter(CHAPTER_A, false),
        queryFn: () => Promise.resolve({ revision: 3 })
      })
    ).resolves.toEqual({ revision: 3 });

    expect(client.getQueryData(qk.chapter(CHAPTER_A, true))).toEqual(content);
    expect(chapterDetailRequestFromQueryKey(qk.chapter(CHAPTER_A, false))).toEqual({
      chapter_id: CHAPTER_A,
      include_content: "false"
    });
    expect(chapterDetailRequestFromQueryKey(qk.chapter(CHAPTER_A, true))).toEqual({
      chapter_id: CHAPTER_A,
      include_content: "true"
    });
    client.clear();
  });

  it("Rule prefix 失效全部 filter 变体但不命中其它项目", async () => {
    const client = createAppQueryClient();
    const projectAKeys = [
      qk.rules(PROJECT_A),
      qk.rules(PROJECT_A, { chapter_number: 1 }),
      qk.rules(PROJECT_A, { volume_id: VOLUME_A }),
      qk.rules(PROJECT_A, { chapter_number: 1, volume_id: VOLUME_A })
    ] as const;
    const projectBKey = qk.rules(PROJECT_B, { chapter_number: 1, volume_id: VOLUME_A });
    projectAKeys.forEach((key) => client.setQueryData(key, { rows: [] }));
    client.setQueryData(projectBKey, { rows: [] });

    await invalidateRuleLists(client, PROJECT_A);

    projectAKeys.forEach((key) => {
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    });
    expect(client.getQueryState(projectBKey)?.isInvalidated).toBe(false);
    client.clear();
  });

  it("chapterRoot 同时失效 false/true；version list exact 不污染 immutable content", async () => {
    const client = createAppQueryClient();
    const metadataKey = qk.chapter(CHAPTER_A, false);
    const contentKey = qk.chapter(CHAPTER_A, true);
    const otherKey = qk.chapter(CHAPTER_B, true);
    const versionListKey = qk.chapterVersions(CHAPTER_A);
    const immutableKey = qk.chapterVersionContent(CHAPTER_A, "abcdef0");
    [metadataKey, contentKey, otherKey, versionListKey, immutableKey].forEach((key) =>
      client.setQueryData(key, { value: true })
    );

    await invalidateChapterDetails(client, CHAPTER_A);
    await invalidateChapterVersionList(client, CHAPTER_A);

    expect(client.getQueryState(metadataKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(contentKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(versionListKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(immutableKey)?.isInvalidated).toBe(false);
    client.clear();
  });
});
