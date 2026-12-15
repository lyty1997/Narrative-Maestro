// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实 QueryClient 验证历史证据身份、翻页、不可变缓存和乱序返回。
 */

import { InfiniteQueryObserver, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type PropsWithChildren, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateChapterVersionList } from "../../apps/web/src/api/query-cache.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { chapterVersionListRequest, CursorReadAuthorityError } from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  checkVersion,
  checkDirection,
  fetchVersion,
  fetchVersionDiff,
  fetchVersionPage,
  VersionIdentityError,
  type VersionPage
} from "../../apps/web/src/features/versions/api.ts";
import {
  projectVersions,
  versionContentOptions,
  versionDiffOptions,
  versionListOptions
} from "../../apps/web/src/features/versions/queries.ts";
import { useVersion, useVersions } from "../../apps/web/src/features/versions/use-versions.ts";
import { setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import { CHAPTER, SHA, OTHER, EVENT } from "../helpers/writer-fixture.ts";
import {
  BASE,
  OLDER,
  CURSOR,
  latest,
  revision,
  initial,
  historyReply,
  difference,
  versionBody,
  delayedVersion
} from "../helpers/versions.ts";
import { writerFetch, writerJson, writerFailure } from "../helpers/writer-stream.ts";
setupChapterBrowser();

const api = "/api/v1/chapters/" + CHAPTER;
const first = api + "/versions?limit=20";
const path = api + "/versions/" + SHA;
const direction = { chapter_id: CHAPTER, base: BASE, head: SHA };
const content = { chapter_id: CHAPTER, sha: SHA };
const list = { chapter_id: CHAPTER, limit: 20 } as const;
const context = { signal: new AbortController().signal, traceId: EVENT };
function serve(plan: Parameters<typeof writerFetch>[0]) {
  const { requests, fetcher } = writerFetch(plan);
  vi.stubGlobal("fetch", fetcher);
  return requests;
}
let client: ReturnType<typeof createAppQueryClient>;
beforeEach(() => {
  client = createAppQueryClient("browser");
});
afterEach(() => {
  client.clear();
});
function wrapper({ children }: PropsWithChildren): ReactElement {
  return createElement(QueryClientProvider, { client }, children);
}

describe("#215 历史查询", () => {
  it("三种 GET 绑定章节、SHA 和方向，信号、trace 与不透明游标原样传递", async () => {
    const requests = serve((url) =>
      url === path
        ? writerJson(versionBody())
        : url.includes("/diff?")
          ? writerJson(difference())
          : historyReply([latest], CURSOR)
    );
    await expect(fetchVersionPage({ ...list, cursor: CURSOR }, context)).resolves.toMatchObject({
      cursor: CURSOR,
      chapterId: CHAPTER,
      items: [latest]
    });
    await expect(fetchVersion(content, context)).resolves.toEqual(versionBody());
    await expect(fetchVersionDiff(direction, context)).resolves.toEqual(difference());
    expect(requests.map((r) => r.path)).toEqual([
      first + "&" + new URLSearchParams({ cursor: CURSOR }).toString(),
      path,
      api + "/diff?base=" + BASE + "&head=" + SHA
    ]);
    for (const { init } of requests) {
      expect(init.method).toBe("GET");
      expect(init.body).toBeUndefined();
      const headers = new Headers(init.headers);
      expect(headers.get("X-Trace-Id")).toBe(EVENT);
      expect(headers.has("Idempotency-Key")).toBe(false);
      expect(init.signal).toBeDefined();
    }
  });
  it("发送前快照阻止调用方在读取期间替换预期身份", async () => {
    const pending = delayedVersion();
    const headers = { ...content };
    const requests = serve(() => pending.promise);
    const call = fetchVersion(headers, context);
    headers.sha = OLDER;
    pending.resolve(writerJson(versionBody(initial)));
    await expect(call).rejects.toThrow(VersionIdentityError);
    expect(requests.map((r) => r.path)).toEqual([path]);
  });
  it.each(["", "123abc", "../../", "?", "a".repeat(65), "xyzabcd"])(
    "错误 SHA %j 在网络前被拒",
    async (sha) => {
      const requests = serve(() => writerJson(null));
      await expect(fetchVersion({ ...content, sha }, context)).rejects.toThrow();
      await expect(fetchVersionDiff({ ...direction, base: sha }, context)).rejects.toThrow();
      expect(requests).toHaveLength(0);
    }
  );
  it("不借详情 key、游标或其它章的列表身份", async () => {
    expect(() =>
      chapterVersionListRequest({ queryKey: qk.chapterVersionContent(CHAPTER, SHA), pageParam: null })
    ).toThrow();
    expect(() => chapterVersionListRequest({ queryKey: qk.chapters(CHAPTER), pageParam: null })).toThrow();
    expect(() => versionListOptions(client, "invalid")).toThrow();
    const requests = serve(() => historyReply([{ ...latest, chapter_id: OTHER }]));
    await expect(fetchVersionPage({ ...list, cursor: "" }, context)).rejects.toThrow();
    await expect(fetchVersionPage(list, context)).rejects.toThrow(VersionIdentityError);
    expect(requests).toHaveLength(1);
  });
  it.each([{ cursor: CURSOR }, { limit: 21 }, { has_more: true }, { next_cursor: "", has_more: true }])(
    "响应页游标信息不一致 %j",
    async (change) => {
      serve(() => historyReply([latest], null, null, change));
      await expect(fetchVersionPage(list, context)).rejects.toThrow();
    }
  );
  it("空稿有别于空响应。未知 source、跨章与随机未选 SHA 均不入缓存", async () => {
    for (const broken of [
      { source: "other" },
      { chapter_id: OTHER },
      { sha: OLDER },
      { content_markdown: null }
    ]) {
      serve(() => writerJson({ ...versionBody(), ...broken }));
      await expect(client.query(versionContentOptions(content))).rejects.toThrow();
      expect(client.getQueryData(qk.chapterVersionContent(CHAPTER, SHA))).toBeUndefined();
    }
    serve(() => writerJson({ ...versionBody(), content_markdown: "" }));
    await expect(client.query(versionContentOptions(content))).resolves.toMatchObject({
      content_markdown: ""
    });
    expect(() => checkVersion(content, versionBody(initial))).toThrow(VersionIdentityError);
  });
  it.each([
    { chapter_id: OTHER },
    { base_sha: OLDER },
    { head_sha: OLDER },
    { base_sha: SHA, head_sha: BASE },
    { diff_truncated: undefined },
    { stats: { added_lines: -1, removed_lines: 2 } }
  ])("拒绝差异串线或缺字段 %j", async (change) => {
    const broken = { ...difference(), ...change };
    serve(() => writerJson(broken));
    await expect(client.query(versionDiffOptions(direction))).rejects.toThrow();
    expect(client.getQueryData(qk.chapterDiff(CHAPTER, BASE, SHA))).toBeUndefined();
    expect(() => checkDirection(direction, broken)).toThrow();
  });
  it("三组内容键与两条方向独立。刷新列表不污染已命中的 SHA", async () => {
    const requests = serve((raw) => {
      const url = new URL(raw, "http://nm.test");
      if (raw.includes("/diff?"))
        return writerJson(url.searchParams.get("base") === BASE ? difference() : difference(SHA, BASE, true));
      if (raw.includes("?limit")) return historyReply();
      const item = raw.endsWith(BASE) ? revision : latest;
      return writerJson(
        versionBody(raw.includes(OTHER) ? { ...item, chapter_id: OTHER, message: "他章" } : item)
      );
    });
    for (const input of [content, { ...content, chapter_id: OTHER }, { ...content, sha: BASE }]) {
      const options = versionContentOptions(input);
      const data = await client.query(options);
      expect(data).toMatchObject(input);
      expect(client.getQueryData(qk.chapterVersionContent(input.chapter_id, input.sha))).toEqual(data);
    }
    await client.infiniteQuery(versionListOptions(client, CHAPTER));
    await client.query(versionDiffOptions(direction));
    await client.query(versionDiffOptions({ ...direction, base: SHA, head: BASE }));
    await invalidateChapterVersionList(client, CHAPTER);
    expect(client.getQueryState(qk.chapterVersions(CHAPTER))?.isInvalidated).toBe(true);
    const immutable = qk.chapterVersionContent(CHAPTER, SHA);
    expect(client.getQueryState(immutable)?.isInvalidated).toBe(false);
    const data = client.getQueryData(immutable);
    expect(await client.query(versionContentOptions(content))).toBe(data);
    expect(client.getQueryData(qk.chapterDiff(CHAPTER, SHA, BASE))).toEqual(difference(SHA, BASE, true));
    expect(client.getQueryData(qk.chapterDiff(CHAPTER, BASE, SHA))).toEqual(difference());
    expect(requests).toHaveLength(6);
  });
});

describe("#215 只接受当前列表的完整前缀", () => {
  const page: VersionPage = {
    chapterId: CHAPTER,
    items: [latest, revision],
    cursor: null,
    next_cursor: CURSOR
  };
  const nextPage: VersionPage = { chapterId: CHAPTER, items: [initial], cursor: CURSOR, next_cursor: null };
  it.each([
    { chapterId: OTHER },
    { items: [latest] },
    { items: [{ ...initial, chapter_id: OTHER }] },
    { items: [latest, initial] },
    { items: [{ ...initial, created_at: latest.created_at }] },
    { cursor: "另一条链" },
    { next_cursor: CURSOR },
    { next_cursor: "" },
    { items: [], next_cursor: "next" }
  ])("连续页不允许重复、乱序、回环和跨章 %j", (change) => {
    expect(() =>
      projectVersions({ pages: [page, { ...nextPage, ...change }], pageParams: [null, CURSOR] }, CHAPTER)
    ).toThrow(VersionIdentityError);
  });
  it("同毫秒落版按 SHA 降序，后续游标不得回到更早的中间页", () => {
    const same = { ...revision, created_at: latest.created_at };
    expect(
      projectVersions(
        { pages: [{ ...page, items: [same, latest] }, nextPage], pageParams: [null, CURSOR] },
        CHAPTER
      )
    ).toEqual([same, latest, initial]);
    expect(() => projectVersions({ pages: [page], pageParams: [] }, CHAPTER)).toThrow(VersionIdentityError);
    expect(() =>
      projectVersions(
        {
          pages: [
            page,
            { ...nextPage, next_cursor: "third" },
            { ...nextPage, cursor: "third", next_cursor: CURSOR }
          ],
          pageParams: [null, CURSOR, "third"]
        },
        CHAPTER
      )
    ).toThrow(VersionIdentityError);
  });
  it("翻页连点只取一次，刷新时逐页沿新链推进，分页标记只进 pageParams", async () => {
    const cursor2 = "更新后的游标";
    let cursor = CURSOR;
    const requests = serve((url) =>
      url === first ? historyReply([latest, revision], null, cursor) : historyReply([initial], cursor)
    );
    const view = renderHook(() => useVersions(CHAPTER), { wrapper });
    await waitFor(() => {
      expect(view.result.current.versions).toHaveLength(2);
    });
    await act(async () => {
      await Promise.all([view.result.current.loadMore(), view.result.current.loadMore()]);
    });
    await waitFor(() => {
      expect(view.result.current.versions).toEqual([latest, revision, initial]);
    });
    expect(view.result.current.hasNextPage).toBe(false);
    const key = qk.chapterVersions(CHAPTER);
    expect(
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.queryKey)
    ).toEqual([key]);
    expect(client.getQueryData(key)).toMatchObject({ pageParams: [null, CURSOR] });
    cursor = cursor2;
    await act(async () => {
      await view.result.current.refetch();
    });
    expect(requests.map((r) => r.path)).toEqual([
      first,
      first + "&" + new URLSearchParams({ cursor: CURSOR }).toString(),
      first,
      first + "&" + new URLSearchParams({ cursor: cursor2 }).toString()
    ]);
    expect(client.getQueryData(key)).toMatchObject({ pageParams: [null, cursor2] });
  });
  it("即使真走追加分支，外部游标也不能跳过已验证末尾", async () => {
    const requests = serve(() => historyReply([latest], null, CURSOR));
    const options = versionListOptions(client, CHAPTER);
    await client.infiniteQuery(options);
    const observer = new InfiniteQueryObserver(client, {
      ...options,
      getNextPageParam: () => "另一章的续页"
    });
    try {
      await expect(observer.fetchNextPage({ throwOnError: true })).rejects.toThrow(CursorReadAuthorityError);
      expect(requests).toHaveLength(1);
      expect(client.getQueryData(qk.chapterVersions(CHAPTER))).toMatchObject({ pageParams: [null] });
    } finally {
      observer.destroy();
    }
  });
  it("即便把其他列表的游标放进请求也必须在联网前拒绝", async () => {
    const requests = serve(() => historyReply([latest], null, CURSOR));
    const options = versionListOptions(client, CHAPTER);
    await client.infiniteQuery(options);
    await expect(
      client.infiniteQuery({ ...options, initialPageParam: "另一章传来的值", staleTime: 0 })
    ).rejects.toThrow(CursorReadAuthorityError);
    expect(requests).toHaveLength(1);
    expect(client.getQueryData(qk.chapterVersions(CHAPTER))).toMatchObject({ pageParams: [null] });
  });
  it("已有正确游标也不能拿续页当首页，替换已核对的前缀", async () => {
    const options = versionListOptions(client, CHAPTER);
    const requests = serve((url) =>
      url === first ? historyReply([latest], null, CURSOR) : historyReply([revision], CURSOR)
    );
    await client.infiniteQuery(options);
    await expect(
      client.infiniteQuery({ ...options, initialPageParam: CURSOR, staleTime: 0 })
    ).rejects.toThrow(CursorReadAuthorityError);
    expect(requests).toHaveLength(1);
    expect(client.getQueryData(qk.chapterVersions(CHAPTER))).toMatchObject({ pageParams: [null] });
  });

  it("作废后的旧续页即使忽略取消，也不能回填；重新读首页后才能操作", async () => {
    const wait = delayedVersion();
    let original = true;
    const requests = serve((url) =>
      url === first
        ? original
          ? historyReply([latest], null, CURSOR)
          : historyReply([revision])
        : wait.promise
    );
    const view = renderHook(() => useVersions(CHAPTER), { wrapper });
    await waitFor(() => {
      expect(view.result.current.versions).toHaveLength(1);
    });
    let pending: Promise<void> | undefined;
    act(() => {
      pending = view.result.current.loadMore();
    });
    await waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    original = false;
    await act(async () => {
      await client.invalidateQueries({
        queryKey: qk.chapterVersions(CHAPTER),
        exact: true,
        refetchType: "none"
      });
    });
    await act(async () => {
      wait.resolve(historyReply([initial], CURSOR));
      await pending;
    });
    await waitFor(() => {
      expect(view.result.current.versions).toHaveLength(0);
    });
    await act(async () => {
      await view.result.current.refetch();
    });
    await waitFor(() => {
      expect(view.result.current.versions).toEqual([revision]);
    });
  });
  it("章节切换时慢返回不能替换同 SHA 的新章，卸载取消原读取", async () => {
    const wait = delayedVersion();
    const requests = serve((url) =>
      url === path
        ? wait.promise
        : writerJson({ ...versionBody(), chapter_id: OTHER, content_markdown: "新章" })
    );
    const view = renderHook((chapter_id) => useVersion({ chapter_id, sha: SHA }), {
      wrapper,
      initialProps: CHAPTER
    });
    await waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    view.rerender(OTHER);
    await waitFor(() => {
      expect(view.result.current.data?.content_markdown).toBe("新章");
    });
    await act(async () => {
      wait.resolve(writerJson(versionBody()));
      await wait.promise;
    });
    expect(requests[0]?.init.signal?.aborted).toBe(true);
    expect(client.getQueryData(qk.chapterVersionContent(CHAPTER, SHA))).toBeUndefined();
    expect(view.result.current.data?.content_markdown).toBe("新章");
  });
  it("续页临时失败保留正确前缀供重试，随后发现错误章节则停止", async () => {
    let temporary = true;
    serve((url) =>
      url === first
        ? historyReply([latest], null, CURSOR)
        : temporary
          ? writerFailure("gitea.unavailable", 503)
          : historyReply([{ ...initial, chapter_id: OTHER }], CURSOR)
    );
    const view = renderHook(() => useVersions(CHAPTER), { wrapper });
    await waitFor(() => {
      expect(view.result.current.versions).toHaveLength(1);
    });
    await act(async () => {
      await view.result.current.loadMore();
    });
    await waitFor(() => {
      expect(view.result.current.isFetchNextPageError).toBe(true);
    });
    expect(view.result.current.versions).toEqual([latest]);
    temporary = false;
    await act(async () => {
      await view.result.current.loadMore();
    });
    await waitFor(() => {
      expect(view.result.current.error).toBeInstanceOf(VersionIdentityError);
    });
    expect(view.result.current.versions).toHaveLength(0);
  });
});
