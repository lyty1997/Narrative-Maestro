/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 QueryClient stale/gc/retry defaults、SSR timer 边界与 mutation 零重试。
 */

import { MutationObserver, QueryObserver, onlineManager } from "@tanstack/query-core";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../../apps/web/src/api/client.ts";
import {
  invalidateChapterDraft,
  invalidateProjectList,
  invalidateRuleLists,
  readWithQuerySignal,
  removeChapterDraft
} from "../../apps/web/src/api/query-cache.ts";
import {
  createChapterDetailQueryOptions,
  createOutlineTreeQueryOptions
} from "../../apps/web/src/api/query-options.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import {
  QUERY_GC_TIME_MS,
  QUERY_STALE_TIME_MS,
  QueryPolicyContractError,
  createAppQueryClient,
  queryGcTimeForRuntime,
  shouldRetryQuery,
  staleTimeForQueryKey
} from "../../apps/web/src/api/query-policy.ts";
import { ApiPreResponseNetworkError } from "../../apps/web/src/api/transport-errors.ts";

const PROJECT_ID = "018f0000-0000-7000-8000-000000000011";
const CHAPTER_ID = "018f0000-0000-7000-8000-000000000012";
const REQUEST_ID = "018f0000-0000-7000-8000-000000000013";
const TRACE_ID = "018f0000-0000-7000-8000-000000000014";

describe("QueryClient cache policy", () => {
  it("大纲和规则的第二次缓存写入保留作者 JSON 字段", () => {
    const client = createAppQueryClient("server");
    for (const [key, field] of [
      [qk.outlineTree(PROJECT_ID), "metadata"],
      [qk.rules(PROJECT_ID), "writing_constraints"]
    ] as const) {
      const json = { ["__proto__"]: { author: true } };
      client.setQueryData(key, [{ [field]: {} }]);
      client.setQueryData(key, [{ [field]: json }]);
      expect(JSON.stringify(client.getQueryData(key))).toBe(JSON.stringify([{ [field]: json }]));
    }
    client.clear();
  });
  it("按资源族设置 staleTime，sha content immutable，prefix-only/unknown key fail loud", () => {
    expect(staleTimeForQueryKey(qk.authMe)).toBe(QUERY_STALE_TIME_MS.authMe);
    expect(staleTimeForQueryKey(qk.projects())).toBe(QUERY_STALE_TIME_MS.projectList);
    expect(staleTimeForQueryKey(qk.project(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.projectDetail);
    expect(staleTimeForQueryKey(qk.projectReconciliation(PROJECT_ID))).toBe(
      QUERY_STALE_TIME_MS.localEvidence
    );
    expect(staleTimeForQueryKey(qk.directorMessageEvidence(PROJECT_ID))).toBe(
      QUERY_STALE_TIME_MS.localEvidence
    );
    expect(staleTimeForQueryKey(qk.directorInput(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.localEvidence);
    expect(staleTimeForQueryKey(qk.directorChapterInput(PROJECT_ID, CHAPTER_ID))).toBe(
      QUERY_STALE_TIME_MS.localEvidence
    );
    expect(staleTimeForQueryKey(qk.directorWorkspaceMessages(PROJECT_ID))).toBe(
      QUERY_STALE_TIME_MS.directorMessages
    );
    expect(staleTimeForQueryKey(qk.directorPendingTurn(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.localEvidence);
    expect(staleTimeForQueryKey(qk.directorMessages(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.directorMessages);
    expect(staleTimeForQueryKey(qk.outlineTree(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.outlineTree);
    expect(staleTimeForQueryKey(qk.rules(PROJECT_ID))).toBe(QUERY_STALE_TIME_MS.ruleList);
    expect(staleTimeForQueryKey(qk.chapterRule(PROJECT_ID, CHAPTER_ID))).toBe(QUERY_STALE_TIME_MS.ruleList);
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

  it("browser L2 draft 使用有界内存 gc，精确 remove 不影响其它 cache", () => {
    const client = createAppQueryClient("browser");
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

    client.clear();
  });

  it("SSR request-local QueryClient 保持 Infinity 且不注册 GC timer", () => {
    vi.useFakeTimers();
    try {
      const client = createAppQueryClient("server");
      const detectedServerClient = createAppQueryClient();
      const key = qk.project(PROJECT_ID);
      const defaults = client.defaultQueryOptions({ queryKey: key });

      expect(queryGcTimeForRuntime("server")).toBe(Number.POSITIVE_INFINITY);
      expect(defaults.gcTime).toBe(Number.POSITIVE_INFINITY);
      expect(detectedServerClient.defaultQueryOptions({ queryKey: key }).gcTime).toBe(
        Number.POSITIVE_INFINITY
      );
      client.setQueryData(key, { title: "SSR 项目" });
      expect(client.getQueryCache().find({ queryKey: key })?.gcTime).toBe(Number.POSITIVE_INFINITY);
      expect(vi.getTimerCount()).toBe(0);
      client.clear();
      detectedServerClient.clear();
    } finally {
      vi.useRealTimers();
    }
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
  it("transport 标记的 pre-response 网络错误最多自动 retry 1 次", async () => {
    const client = createAppQueryClient("browser");
    const key = qk.project(PROJECT_ID);
    client.setQueryDefaults(key, { retryDelay: 0 });
    const queryFn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new ApiPreResponseNetworkError(new TypeError("fetch failed")))
      .mockResolvedValueOnce("ok");

    await expect(client.query({ queryKey: key, queryFn })).resolves.toBe("ok");
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(shouldRetryQuery(1, new ApiPreResponseNetworkError(new TypeError("still down")))).toBe(false);
    client.clear();
  });

  it("裸 TypeError、ApiError、普通 Error 与 AbortError 均零自动 retry", async () => {
    expect(shouldRetryQuery(0, new TypeError("response body failed"))).toBe(false);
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
    const client = createAppQueryClient("browser");
    const mutationFn = vi.fn(async (): Promise<never> =>
      Promise.reject(new ApiPreResponseNetworkError(new TypeError("network")))
    );
    const observer = new MutationObserver(client, { mutationFn });

    await expect(observer.mutate(undefined)).rejects.toBeInstanceOf(ApiPreResponseNetworkError);
    expect(mutationFn).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it("mutation 离线时立即执行并结算，重连不恢复旧操作", async () => {
    const client = createAppQueryClient("browser");
    const failure = new ApiPreResponseNetworkError(new TypeError("offline"));
    const mutationFn = vi.fn(async (): Promise<never> => Promise.reject(failure));
    const observer = new MutationObserver(client, { mutationFn });

    onlineManager.setOnline(false);
    try {
      await expect(observer.mutate(undefined)).rejects.toBe(failure);
      expect(mutationFn).toHaveBeenCalledTimes(1);
      expect(observer.getCurrentResult().isPaused).toBe(false);

      onlineManager.setOnline(true);
      await Promise.resolve();
      expect(mutationFn).toHaveBeenCalledTimes(1);
    } finally {
      onlineManager.setOnline(true);
      client.clear();
    }
  });

  it("active project list refetch 失败时 invalidation promise 拒绝", async () => {
    const client = createAppQueryClient("browser");
    const refreshError = new Error("project list refetch failed");
    const queryFn = vi.fn(async (): Promise<never> => Promise.reject(refreshError));
    const key = qk.projects();
    client.setQueryData(key, { pages: [], pageParams: [] });
    const observer = new QueryObserver(client, { queryKey: key, queryFn });
    const unsubscribe = observer.subscribe(() => undefined);

    try {
      await expect(invalidateProjectList(client)).rejects.toBe(refreshError);
      expect(queryFn).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      client.clear();
    }
  });

  it("创建前已发出的首次项目 GET 不会结算写入后的刷新", async () => {
    const client = createAppQueryClient("browser");
    const key = qk.projects();
    let finish: ((value: string[]) => void) | undefined;
    const previous = new Promise<string[]>((resolve) => {
      finish = resolve;
    });
    const read = vi
      .fn<() => Promise<string[]>>()
      .mockReturnValueOnce(previous)
      .mockResolvedValue([PROJECT_ID]);
    const observer = new QueryObserver(client, { queryKey: key, queryFn: read });
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      expect(read).toHaveBeenCalledTimes(1);
      const refresh = invalidateProjectList(client);
      finish?.([]);
      await refresh;
      expect(client.getQueryData(key)).toEqual([PROJECT_ID]);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      finish?.([]);
      unsubscribe();
      client.clear();
    }
  });

  it.each([false, true])(
    "活动的作品列表离线暂停时把刷新尚未完成交给创建表单（缓存写入 %s）",
    async (writeCache) => {
      const client = createAppQueryClient("browser");
      const key = qk.projects();
      client.setQueryData(key, { pages: [], pageParams: [] });
      const read = vi.fn(() => Promise.resolve({ pages: [], pageParams: [] }));
      const observer = new QueryObserver(client, { queryKey: key, queryFn: read });
      const unsubscribe = observer.subscribe(() => undefined);
      const stop = client.getQueryCache().subscribe((event) => {
        if (writeCache && event.type === "updated" && event.action.type === "fetch")
          client.setQueryData(key, { pages: [], pageParams: [] });
      });
      try {
        onlineManager.setOnline(false);
        await expect(invalidateProjectList(client)).rejects.toThrow("尚未完成");
        expect(client.getQueryState(key)?.fetchStatus).toBe("idle");
        expect(client.getQueryState(key)?.isInvalidated).toBe(!writeCache);
        expect(read).not.toHaveBeenCalled();
      } finally {
        stop();
        unsubscribe();
        client.clear();
        onlineManager.setOnline(true);
      }
    }
  );

  it("无取消信号的离线刷新失败后取消暂停读取，卸载后重连不续发", async () => {
    const client = createAppQueryClient("browser");
    const key = qk.projects();
    client.setQueryData(key, { pages: [], pageParams: [] });
    const read = vi.fn(() => Promise.resolve({ pages: [], pageParams: [] }));
    const observer = new QueryObserver(client, { queryKey: key, queryFn: read });
    client.mount();
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      onlineManager.setOnline(false);
      await expect(invalidateProjectList(client)).rejects.toThrow("尚未完成");
      expect(client.getQueryState(key)?.fetchStatus).toBe("idle");
      unsubscribe();
      onlineManager.setOnline(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(read).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      client.unmount();
      client.clear();
      onlineManager.setOnline(true);
    }
  });

  it("一个规则列表刷新失败时取消同次刷新仍在进行的其他列表", async () => {
    const client = createAppQueryClient("browser");
    const first = qk.rules(PROJECT_ID);
    const second = qk.rules(PROJECT_ID, { chapter_number: 3 });
    client.setQueryData(first, []);
    client.setQueryData(second, []);
    const failure = new Error("first rule list failed");
    const cancelled = vi.fn();
    const firstObserver = new QueryObserver(client, {
      queryKey: first,
      queryFn: () => Promise.reject(failure),
      retry: false
    });
    const secondObserver = new QueryObserver(client, {
      queryKey: second,
      queryFn: ({ signal }) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            cancelled();
            reject(signal.reason instanceof Error ? signal.reason : new Error("cancelled"));
          });
        }),
      retry: false
    });
    const stopFirst = firstObserver.subscribe(() => undefined);
    const stopSecond = secondObserver.subscribe(() => undefined);
    try {
      await expect(invalidateRuleLists(client, PROJECT_ID, new AbortController().signal)).rejects.toBe(
        failure
      );
      expect(cancelled).toHaveBeenCalledOnce();
      expect(client.getQueryState(second)?.fetchStatus).toBe("idle");
    } finally {
      stopFirst();
      stopSecond();
      client.clear();
    }
  });

  it("旧读取等待被取消时不得取消已由新 owner 接管的同一查询", async () => {
    const client = createAppQueryClient("browser");
    const key = qk.projects();
    const filters = { queryKey: key, exact: true };
    const abort = new AbortController();
    const cancelled = vi.fn();
    let finish: ((value: string[]) => void) | undefined;
    const options = {
      queryKey: key,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        new Promise<string[]>((resolve) => {
          finish = resolve;
          signal.addEventListener("abort", cancelled);
        })
    };
    try {
      const previous = readWithQuerySignal(client, filters, abort.signal, () => client.query(options));
      const next = readWithQuerySignal(client, filters, undefined, () => client.query(options));
      abort.abort();
      await expect(previous).rejects.toMatchObject({ name: "AbortError" });
      expect(cancelled).not.toHaveBeenCalled();
      finish?.([PROJECT_ID]);
      await expect(next).resolves.toEqual([PROJECT_ID]);
    } finally {
      abort.abort();
      finish?.([]);
      client.clear();
    }
  });
});

it.each(["大纲", "章节", "新读取接管"] as const)("查询取消保留实际读取的截止原因 %s", async (mode) => {
  const client = createAppQueryClient("browser");
  const stop = new AbortController();
  let current: AbortSignal | undefined;
  let finish!: (value: string) => void;
  const result = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const read = (_input: unknown, context: { signal: AbortSignal }) => {
    current = context.signal;
    return result;
  };
  const chapter = createChapterDetailQueryOptions(PROJECT_ID, true, read);
  const outline = createOutlineTreeQueryOptions(PROJECT_ID, read);
  function run(signal?: AbortSignal) {
    return mode === "章节"
      ? readWithQuerySignal(client, { queryKey: chapter.queryKey, exact: true }, signal, () =>
          client.query(chapter)
        )
      : readWithQuerySignal(client, { queryKey: outline.queryKey, exact: true }, signal, () =>
          client.query(outline)
        );
  }
  try {
    const first = run(stop.signal);
    await vi.waitFor(() => {
      expect(current).toBeDefined();
    });
    const second = mode === "新读取接管" ? run() : undefined;
    const cause = new DOMException("deadline", "TimeoutError");
    stop.abort(cause);
    await expect(first).rejects.toBe(cause);
    if (second) {
      expect(current?.aborted).toBe(false);
      finish("fresh");
      expect(await second).toBe("fresh");
    } else expect(current?.reason).toBe(cause);
  } finally {
    finish("done");
    client.clear();
  }
});
