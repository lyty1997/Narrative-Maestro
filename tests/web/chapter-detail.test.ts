// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证章节详情的内容模式、项目归属和受控功能挂载。
 */

import type { ChapterResource, ProjectResource } from "@narrative-maestro/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import {
  Activity,
  createElement,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactElement,
  type ReactNode
} from "react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { ApiClientContractError } from "../../apps/web/src/api/client.ts";
import { WorkspaceActivityPublisherProvider } from "../../apps/web/src/features/workspace/activity-context.tsx";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import {
  ChapterDetail,
  type ChapterDetailSlotProps,
  type ChapterDetailSlots
} from "../../apps/web/src/features/chapters/chapter-detail.tsx";
import {
  ChapterDetailContractError,
  fetchChapterDetail,
  validateChapterDetail
} from "../../apps/web/src/features/chapters/detail-api.ts";
import { useChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { WorkspaceProjectProvider } from "../../apps/web/src/features/workspace/project-context.tsx";

const PROJECT = "018f0000-0000-7000-8000-000000000c01";
const OTHER = "018f0000-0000-7000-8000-000000000c02";
const CHAPTER = "018f0000-0000-7000-8000-000000000c03";
const OTHER_CHAPTER = "018f0000-0000-7000-8000-000000000c04";
const VOLUME = "018f0000-0000-7000-8000-000000000c05";
const REQUEST = "018f0000-0000-7000-8000-000000000c06";
const TRACE = "018f0000-0000-7000-8000-000000000c07";
const DATE = "2026-08-01T00:00:00.000Z";
const sessionDate = vi.hoisted(() => ({ user: { timezone: "Asia/Shanghai" } }));
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({
  useAuthSession: () => ({ state: { kind: "authenticated", session: sessionDate } })
}));
const clients = new Set<ReturnType<typeof createAppQueryClient>>();
const originalLocks = Object.getOwnPropertyDescriptor(window.navigator, "locks");

function project(id = PROJECT): ProjectResource {
  return {
    id,
    title: "项目",
    template_id: "xuanhuan",
    status: "WRITING",
    guidance_level: "balanced",
    auto_advance: false,
    git_repo_ready: true,
    model_preferences: {},
    style_config: {},
    monthly_cost_limit_microunits: 30_000_000,
    currency: "CNY",
    created_at: DATE,
    updated_at: DATE
  };
}

function chapter(overrides: Partial<ChapterResource> = {}): ChapterResource {
  return {
    id: CHAPTER,
    project_id: PROJECT,
    volume_id: VOLUME,
    chapter_number: 2,
    title: "流放诏书",
    status: "BACKLOG",
    draft_substate: null,
    git_ref: null,
    revision: 1,
    draft_revision: 1,
    draft_updated_at: null,
    has_unpublished_draft: false,
    created_at: DATE,
    updated_at: DATE,
    ...overrides
  };
}

function success(data: unknown): Response {
  return new Response(JSON.stringify({ data, meta: { request_id: REQUEST, trace_id: TRACE } }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function failure(code: string, status: number): Response {
  return new Response(
    JSON.stringify({ error_code: code, params: {}, request_id: REQUEST, trace_id: TRACE }),
    {
      status,
      headers: { "content-type": "application/json" }
    }
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function appClient(): ReturnType<typeof createAppQueryClient> {
  const client = createAppQueryClient("browser");
  clients.add(client);
  return client;
}

function wrapper(client: ReturnType<typeof createAppQueryClient>) {
  return ({ children }: Readonly<{ children: ReactNode }>): ReactElement =>
    createElement(QueryClientProvider, { client }, children);
}

function Slot({ projectId, chapter: resource }: ChapterDetailSlotProps): ReactElement {
  return createElement("button", { type: "button" }, `slot ${projectId} ${resource.id}`);
}
const slots: ChapterDetailSlots = {
  writer: Slot,
  autoReview: Slot,
  reviewer: Slot,
  versions: Slot,
  editor: Slot
};

function mount(id = PROJECT, client = appClient(), providedSlots: ChapterDetailSlots = slots) {
  const publisher = { register: vi.fn(() => () => undefined) };
  const element = (projectId: string) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(WorkspaceProjectProvider, {
        project: project(projectId),
        children: createElement(WorkspaceActivityPublisherProvider, {
          publisher,
          children: createElement(ChapterDetail, { chapterId: CHAPTER, slots: providedSlots })
        })
      })
    );
  const view = render(element(id));
  return { client, view, element, publisher };
}

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
  });
});
afterEach(async () => {
  cleanup();
  clients.forEach((client) => {
    client.clear();
  });
  clients.clear();
  if (originalLocks === undefined) Reflect.deleteProperty(window.navigator, "locks");
  else Object.defineProperty(window.navigator, "locks", originalLocks);
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
  window.localStorage.clear();
});

describe("Chapter detail typed GET", () => {
  it("显式发送 false/true 并分别接收元数据和正文", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", (input: string) => {
      requests.push(input);
      return Promise.resolve(
        success(
          input.endsWith("=true") ? chapter({ git_ref: "abcdef0", content_markdown: "正文" }) : chapter()
        )
      );
    });
    const context = { signal: new AbortController().signal, traceId: TRACE };
    const metadata = await fetchChapterDetail({ chapter_id: CHAPTER, include_content: "false" }, context);
    const content = await fetchChapterDetail({ chapter_id: CHAPTER, include_content: "true" }, context);
    expect(metadata.content_markdown).toBeUndefined();
    expect(content.content_markdown).toBe("正文");
    expect(requests).toEqual([
      `/api/v1/chapters/${CHAPTER}?include_content=false`,
      `/api/v1/chapters/${CHAPTER}?include_content=true`
    ]);
  });

  it.each([
    [{ ...chapter(), id: OTHER_CHAPTER }, "false"],
    [{ ...chapter(), content_markdown: "不应出现在元数据" }, "false"],
    [chapter(), "true"],
    [{ ...chapter(), content_markdown: "没有版本引用的正文" }, "true"],
    [chapter({ git_ref: "", content_markdown: "空版本引用" }), "true"],
    [chapter({ git_ref: "abcdefg", content_markdown: "非十六进制引用" }), "true"],
    [chapter({ git_ref: "" }), "false"],
    [{ ...chapter(), status: "FUTURE" }, "false"],
    [{ ...chapter(), draft_substate: "unknown" }, "false"],
    [
      {
        ...chapter(),
        latest_review: {
          id: REQUEST,
          chapter_id: OTHER_CHAPTER,
          reviewed_chapter_revision: 1,
          reviewed_git_ref: "abcdef0",
          round: "textual",
          conclusion: "pass",
          issues: [],
          created_at: DATE
        }
      },
      "false"
    ]
  ] as const)("拒绝身份、正文模式或状态不符合合同的详情 %#", (value, mode) => {
    expect(() => validateChapterDetail(value, { chapter_id: CHAPTER, include_content: mode })).toThrow(
      ChapterDetailContractError
    );
  });

  it("正文 GET 不能将空版本引用冻结为成功快照", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(success(chapter({ git_ref: "", content_markdown: "无基线正文" })))
    );
    await expect(
      fetchChapterDetail(
        { chapter_id: CHAPTER, include_content: "true" },
        { signal: new AbortController().signal, traceId: TRACE }
      )
    ).rejects.toBeInstanceOf(ApiClientContractError);
  });

  it("交给槽位的嵌套审核快照不可变", () => {
    const result = validateChapterDetail(
      chapter({
        latest_review: {
          id: REQUEST,
          chapter_id: CHAPTER,
          reviewed_chapter_revision: 1,
          reviewed_git_ref: "abcdef0",
          round: "textual",
          conclusion: "pass",
          issues: [{ dimension: "style", severity: "minor", summary: "提示" }],
          created_at: DATE
        }
      }),
      { chapter_id: CHAPTER, include_content: "false" }
    );
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.latest_review)).toBe(true);
    expect(Object.isFrozen(result.latest_review?.issues)).toBe(true);
    expect(Object.isFrozen(result.latest_review?.issues[0])).toBe(true);
  });
});

describe("Chapter detail cache", () => {
  it("跨项目读取和刷新均不能取得另一项目的章节资源", async () => {
    const read = vi.fn(() => Promise.resolve(success(chapter())));
    vi.stubGlobal("fetch", read);
    const view = renderHook(() => useChapterDetail(OTHER, CHAPTER, false), { wrapper: wrapper(appClient()) });
    await waitFor(() => {
      expect(view.result.current.isError).toBe(true);
    });
    await act(async () => {
      await expect(view.result.current.refetch()).resolves.toBeUndefined();
    });
    expect(view.result.current.chapter).toBeNull();
    expect(view.result.current.retainedChapter).toBeNull();
    expect(view.result.current.isError).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each(["项目", "章节", "正文模式", "卸载"] as const)(
    "切换%s后旧刷新引用不能读取当前或原来的资源",
    async (change) => {
      const read = vi.fn((url: string) =>
        Promise.resolve(
          success(
            chapter({
              id: url.includes(OTHER_CHAPTER) ? OTHER_CHAPTER : CHAPTER,
              ...(url.includes("include_content=true")
                ? { git_ref: "abc0123", content_markdown: "正文" }
                : {})
            })
          )
        )
      );
      vi.stubGlobal("fetch", read);
      const initialProps = { projectId: PROJECT, chapterId: CHAPTER, content: false };
      const view = renderHook(
        ({ projectId, chapterId, content }) => useChapterDetail(projectId, chapterId, content),
        { initialProps, wrapper: wrapper(appClient()) }
      );
      await waitFor(() => {
        expect(view.result.current.isSuccess).toBe(true);
      });
      const saved = view.result.current.refetch;
      view.rerender(initialProps);
      expect(view.result.current.refetch).toBe(saved);
      if (change === "卸载") view.unmount();
      else {
        view.rerender({
          projectId: change === "项目" ? OTHER : PROJECT,
          chapterId: change === "章节" ? OTHER_CHAPTER : CHAPTER,
          content: change === "正文模式"
        });
        await waitFor(() => {
          expect(view.result.current.isPending).toBe(false);
        });
      }
      const count = read.mock.calls.length;
      await expect(saved()).rejects.toMatchObject({ name: "AbortError" });
      expect(read).toHaveBeenCalledTimes(count);
      if (change !== "卸载") {
        view.rerender(initialProps);
        await expect(saved()).rejects.toMatchObject({ name: "AbortError" });
        expect(read).toHaveBeenCalledTimes(count);
        await act(async () => {
          await view.result.current.refetch();
        });
        expect(read).toHaveBeenCalledTimes(count + 1);
      }
    }
  );

  it("视图卸载立即释放本次刷新等待，其他观察者继续共享同一个 GET", async () => {
    const held = deferred<Response>();
    const read = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(success(chapter()))
      .mockReturnValueOnce(held.promise);
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const options = { wrapper: wrapper(client) };
    const first = renderHook(() => useChapterDetail(PROJECT, CHAPTER, false), options);
    const second = renderHook(() => useChapterDetail(PROJECT, CHAPTER, false), options);
    await waitFor(() => {
      expect(second.result.current.isSuccess).toBe(true);
    });
    const settled = vi.fn();
    const refresh = first.result.current.refetch().then(settled, settled);
    try {
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(2);
      });
      first.unmount();
      await waitFor(() => {
        expect(settled).toHaveBeenCalledOnce();
      });
      expect(read.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
      await act(async () => {
        held.resolve(success(chapter({ revision: 2 })));
        await refresh;
      });
      await waitFor(() => {
        expect(second.result.current.chapter?.revision).toBe(2);
      });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      held.resolve(success(chapter()));
      await refresh;
    }
  });

  it("自动重试前加入新观察者，同一读取仍共用追踪编号，独立刷新才更换", async () => {
    const read = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("断网"))
      .mockImplementation(() => Promise.resolve(success(chapter())));
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const key = qk.chapter(CHAPTER, false);
    const options = { wrapper: wrapper(client) };
    vi.useFakeTimers();
    try {
      const first = renderHook(() => useChapterDetail(PROJECT, CHAPTER, false), options);
      await act(() => vi.advanceTimersByTimeAsync(5));
      expect(client.getQueryState(key)?.fetchFailureCount).toBe(1);
      const request = client.getQueryCache().find({ queryKey: key })?.promise;
      const second = renderHook(() => useChapterDetail(PROJECT, CHAPTER, false), options);
      expect(client.getQueryCache().find({ queryKey: key })?.promise).toBe(request);
      await act(() => vi.advanceTimersByTimeAsync(1100));
      expect(first.result.current.isSuccess).toBe(true);
      expect(second.result.current.isSuccess).toBe(true);
      await act(async () => {
        await second.result.current.refetch();
      });
      const traces = read.mock.calls.map(([, init]) => new Headers(init?.headers).get("X-Trace-Id"));
      expect(traces).toHaveLength(3);
      expect(traces[0]).toBeTruthy();
      expect(traces[1]).toBe(traces[0]);
      expect(traces[2]).not.toBe(traces[0]);
    } finally {
      cleanup();
      client.clear();
      vi.useRealTimers();
    }
  });

  it("false/true 分开缓存；元数据重读不清正文，root 失效命中两者", async () => {
    let title = "流放诏书";
    const reads: string[] = [];
    vi.stubGlobal("fetch", (input: string) => {
      reads.push(input);
      return Promise.resolve(
        success(
          input.endsWith("=true")
            ? chapter({ title, git_ref: "abcdef0", content_markdown: "正文" })
            : chapter({ title })
        )
      );
    });
    const client = appClient();
    const metadata = renderHook(() => useChapterDetail(PROJECT, CHAPTER, false), {
      wrapper: wrapper(client)
    });
    const content = renderHook(() => useChapterDetail(PROJECT, CHAPTER, true), { wrapper: wrapper(client) });
    await waitFor(() => {
      expect(metadata.result.current.isSuccess).toBe(true);
      expect(content.result.current.chapter?.content_markdown).toBe("正文");
    });
    title = "更新后的标题";
    await act(async () => {
      await metadata.result.current.refetch();
    });
    await waitFor(() => {
      expect(metadata.result.current.chapter?.title).toBe("更新后的标题");
    });
    expect(client.getQueryData<ChapterResource>(qk.chapter(CHAPTER, true))?.content_markdown).toBe("正文");
    expect(
      client.getQueryData<ChapterResource>(qk.chapter(CHAPTER, false))?.content_markdown
    ).toBeUndefined();
    const before = reads.length;
    await act(async () => {
      await client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER) });
    });
    expect(reads.slice(before).toSorted()).toEqual([
      `/api/v1/chapters/${CHAPTER}?include_content=false`,
      `/api/v1/chapters/${CHAPTER}?include_content=true`
    ]);
    await waitFor(() => {
      expect(content.result.current.chapter?.content_markdown).toBe("正文");
    });
  });

  it("相同 chapter ID 的缓存不能跨项目开放槽位", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(success(chapter())));
    vi.stubGlobal("fetch", fetchMock);
    const { view, element } = mount();
    expect(await screen.findByRole("heading", { name: "流放诏书" })).toBeVisible();
    expect(screen.getAllByRole("button", { name: `slot ${PROJECT} ${CHAPTER}` })).toHaveLength(5);
    view.rerender(element(OTHER));
    expect(await screen.findByText("找不到该章节")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "流放诏书" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("缓存内错误正文模式或未知状态也不能直接交给槽位", async () => {
    const held = deferred<Response>();
    vi.stubGlobal("fetch", () => held.promise);
    const client = appClient();
    client.setQueryData(qk.chapter(CHAPTER, false), { ...chapter(), content_markdown: "正文" });
    mount(PROJECT, client);
    expect(await screen.findByText("章节读取失败")).toBeVisible();
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
    expect(screen.queryByText("正文")).not.toBeInTheDocument();
  });

  it("形状正确但没有当前查询读取证明的缓存不能开放槽位", async () => {
    const client = appClient();
    client.setQueryData(qk.chapter(CHAPTER, false), chapter());
    vi.stubGlobal("fetch", () => Promise.resolve(success(chapter())));
    mount(PROJECT, client);
    expect(await screen.findByText("章节读取失败")).toBeVisible();
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByRole("heading", { name: "流放诏书" })).toBeVisible();
  });

  it("确认章节删除后不能再次提交前一个版本的旧读取对象", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(success(chapter()))
      .mockResolvedValueOnce(success(chapter({ title: "第二版", revision: 2 })))
      .mockResolvedValueOnce(failure("chapter.not_found", 404));
    vi.stubGlobal("fetch", read);
    const { client } = mount();
    const queryKey = qk.chapter(CHAPTER, false);
    await screen.findByRole("heading", { name: "流放诏书" });
    const first = client.getQueryData<ChapterResource>(queryKey);
    expect(first).toBeDefined();
    await act(() => client.refetchQueries({ queryKey }));
    await screen.findByRole("heading", { name: "第二版" });
    await act(() => client.refetchQueries({ queryKey }));
    await screen.findByText("找不到该章节");
    expect(() => client.setQueryData(queryKey, first)).toThrow(ChapterDetailContractError);
    expect(screen.queryAllByRole("button", { name: /slot/u })).toHaveLength(0);
    expect(screen.getByText("找不到该章节")).toBeVisible();
  });

  it("多个观察者共享同一读取证明，失效后一起使用新结果", async () => {
    const held = deferred<Response>();
    const read = vi
      .fn()
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue(success(chapter({ title: "新标题" })));
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const first = renderHook(() => useChapterDetail(PROJECT, CHAPTER, false), { wrapper: wrapper(client) });
    const second = renderHook(() => useChapterDetail(PROJECT, CHAPTER, false), { wrapper: wrapper(client) });
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      held.resolve(success(chapter()));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(first.result.current.chapter?.title).toBe("流放诏书");
      expect(second.result.current.chapter?.title).toBe("流放诏书");
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER) });
    });
    await waitFor(() => {
      expect(first.result.current.chapter?.title).toBe("新标题");
      expect(second.result.current.chapter?.title).toBe("新标题");
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("临时失败保留期间再次显式失效且不重读，撤下保留槽位", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(success(chapter()))
      .mockResolvedValueOnce(failure("system.dependency_unavailable", 503));
    vi.stubGlobal("fetch", read);
    const { client } = mount();
    await screen.findByRole("heading", { name: "流放诏书" });
    const queryKey = qk.chapterRoot(CHAPTER);
    await act(() => client.invalidateQueries({ queryKey }));
    await screen.findByText("章节读取失败");
    expect(screen.getAllByRole("button", { name: /slot/u })).toHaveLength(5);
    await act(() => client.invalidateQueries({ queryKey, refetchType: "none" }));
    expect(screen.queryAllByRole("button", { name: /slot/u })).toHaveLength(0);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("Activity 恢复后旧刷新引用失效，当前子布局仍能显式读取", async () => {
    const read = vi.fn(() => Promise.resolve(success(chapter())));
    vi.stubGlobal("fetch", read);
    const client = appClient();
    const calls: Promise<void>[] = [];
    let saved!: () => Promise<void>;
    let refreshOnMount = false;
    function Child({ refresh }: { refresh: () => Promise<void> }): null {
      useLayoutEffect(() => {
        saved = refresh;
        if (refreshOnMount) calls.push(refresh());
      }, [refresh]);
      return null;
    }
    function Parent(): ReactElement {
      const result = useChapterDetail(PROJECT, CHAPTER, false);
      return createElement(Child, { refresh: result.refetch });
    }
    const content = createElement(QueryClientProvider, { client }, createElement(Parent));
    const tree = (hidden: boolean) =>
      createElement(Activity, { mode: hidden ? "hidden" : "visible", children: content });
    const view = render(tree(false));
    await waitFor(() => {
      expect(client.getQueryData(qk.chapter(CHAPTER, false))).toBeDefined();
    });
    const old = saved;
    view.rerender(tree(true));
    await expect(old()).rejects.toMatchObject({ name: "AbortError" });
    refreshOnMount = true;
    view.rerender(tree(false));
    await act(() => Promise.all(calls));
    expect(saved).not.toBe(old);
    await expect(old()).rejects.toMatchObject({ name: "AbortError" });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("显式失效但不自动重读时立即关闭已有槽位", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(success(chapter())));
    const { client } = mount();
    await screen.findByRole("heading", { name: "流放诏书" });
    expect(screen.getAllByRole("button", { name: /slot/u })).toHaveLength(5);
    await act(async () => {
      await client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER), refetchType: "none" });
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
    });
    expect(screen.getByText("章节读取失败")).toBeVisible();
  });

  it("活动 Query 被移除或会话退休后，不再发布原缓存中的槽位", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(success(chapter())));
    const session = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const client = session.getSnapshot().client;
    clients.add(client);
    mount(PROJECT, client);
    await screen.findByRole("heading", { name: "流放诏书" });
    const errors = vi.spyOn(console, "error");
    try {
      act(() => {
        client.removeQueries({ queryKey: qk.chapter(CHAPTER, false), exact: true });
      });
      expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    act(() => {
      clients.add(session.rotateSession().client);
    });
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
  });

  it("请求尚在途时切换项目，同一个章节 ID 的旧项目响应不能进入新槽位", async () => {
    const oldRead = deferred<Response>();
    const newRead = deferred<Response>();
    const fetchMock = vi.fn().mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    vi.stubGlobal("fetch", fetchMock);
    const { view, element } = mount();
    expect(screen.getByText("正在读取章节")).toBeVisible();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    view.rerender(element(OTHER));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      oldRead.resolve(success(chapter()));
      await Promise.resolve();
    });
    expect(screen.queryByRole("heading", { name: "流放诏书" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
    await act(async () => {
      newRead.resolve(success(chapter()));
      await Promise.resolve();
    });
    expect(await screen.findByText("找不到该章节")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "流放诏书" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
  });

  it("读取返回与写入缓存之间发生失效时，不把旧响应提交到缓存", async () => {
    const held = deferred<Response>();
    const read = vi.fn(() => held.promise);
    vi.stubGlobal("fetch", read);
    const { client } = mount();
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    const query = client.getQueryCache().find({ queryKey: qk.chapter(CHAPTER, false), exact: true });
    if (query === undefined) throw new Error("缺少在途章节 query");
    const commit = query.setData.bind(query);
    vi.spyOn(query, "setData").mockImplementationOnce((data, options) => {
      void client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER), refetchType: "none" });
      return commit(data, options);
    });
    await act(async () => {
      held.resolve(success(chapter({ title: "不应提交" })));
      await Promise.resolve();
    });
    expect(await screen.findByText("章节读取失败")).toBeVisible();
    expect(client.getQueryData(qk.chapter(CHAPTER, false))).toBeUndefined();
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
  });

  it("首次读取期间被显式失效时，迟到的旧结果不能重新开放槽位", async () => {
    const held = deferred<Response>();
    const read = vi
      .fn()
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue(success(chapter({ title: "新章节状态" })));
    vi.stubGlobal("fetch", read);
    const { client } = mount();
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    let invalidation: Promise<void> | undefined;
    act(() => {
      invalidation = client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER) });
    });
    await act(async () => {
      held.resolve(success(chapter({ title: "已失效的旧状态" })));
      await invalidation;
    });
    expect(screen.queryByRole("heading", { name: "已失效的旧状态" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
    expect(await screen.findByText("章节读取失败")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByRole("heading", { name: "新章节状态" })).toBeVisible();
  });
});

describe("Chapter detail 页面与槽位", () => {
  it.each([
    ["Asia/Shanghai", "2026-08-01T17:00:01.000Z", "2026-08-02"],
    ["America/Los_Angeles", "2026-08-02T01:00:01.000+08:00", "2026-08-01"],
    ["invalid/timezone", "2026-08-01T17:00:01.000Z", "2026-08-02"]
  ])("详情按登录时区 %s 投影草稿日期并保留原始时间戳", async (zone, instant, date) => {
    sessionDate.user.timezone = zone;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(success(chapter({ draft_updated_at: instant }))))
    );
    mount();
    await screen.findByRole("heading", { name: "流放诏书" });
    expect(screen.getByText(date)).toHaveAttribute("datetime", instant);
  });

  it.each(["分开提交", "连续失败", "中间成功尚未渲染"] as const)(
    "确认章节不存在之后 503 不得复活旧槽位，%s",
    async (mode) => {
      const read = vi
        .fn()
        .mockResolvedValueOnce(success(chapter()))
        .mockResolvedValueOnce(failure("chapter.not_found", 404));
      if (mode === "中间成功尚未渲染") read.mockResolvedValueOnce(success(chapter({ revision: 2 })));
      read
        .mockResolvedValueOnce(failure("system.dependency_unavailable", 503))
        .mockResolvedValueOnce(success(chapter({ revision: 3, title: "重新确认的章节" })));
      vi.stubGlobal("fetch", read);
      const { client } = mount();
      await screen.findByRole("heading", { name: "流放诏书" });
      const refresh = () => client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER) });
      if (mode === "分开提交") {
        await act(refresh);
        expect(await screen.findByText("找不到该章节")).toBeVisible();
        await act(refresh);
      } else {
        await act(async () => {
          await refresh();
          if (mode === "中间成功尚未渲染") await refresh();
          await refresh();
        });
      }
      expect(await screen.findByText("章节读取失败")).toBeVisible();
      expect(screen.queryByRole("heading", { name: "流放诏书" })).not.toBeInTheDocument();
      expect(screen.queryAllByRole("button", { name: /slot/u })).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
      expect(await screen.findByRole("heading", { name: "重新确认的章节" })).toBeVisible();
      expect(screen.getAllByRole("button", { name: /slot/u })).toHaveLength(5);
    }
  );

  it("重新挂载已失效的详情不会在新读取成功之前启动旧槽位 effect", async () => {
    const held = deferred<Response>();
    const read = vi.fn().mockResolvedValueOnce(success(chapter())).mockReturnValueOnce(held.promise);
    vi.stubGlobal("fetch", read);
    const { client, view } = mount();
    await screen.findByRole("heading", { name: "流放诏书" });
    view.unmount();
    await client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER), refetchType: "none" });
    const started = vi.fn();
    function Editor({ chapter: snapshot }: ChapterDetailSlotProps): null {
      useEffect(() => {
        started(snapshot.revision);
      }, [snapshot]);
      return null;
    }
    mount(PROJECT, client, { editor: Editor });
    try {
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(2);
      });
      expect(started).not.toHaveBeenCalled();
      expect(screen.getByText("正在读取章节")).toBeVisible();
      await act(async () => {
        held.resolve(success(chapter({ revision: 2 })));
        await held.promise;
      });
      await waitFor(() => {
        expect(started.mock.calls).toEqual([[2]]);
      });
    } finally {
      held.resolve(success(chapter()));
    }
  });

  it.each([
    ["成功", 1],
    ["临时失败", 1],
    ["临时失败", 2]
  ] as const)(
    "连续刷新之间没有渲染时仍保留已接纳的编辑输入，第二次%s，中间版本 %i",
    async (outcome, intermediate) => {
      const held = deferred<Response>();
      const read = vi
        .fn()
        .mockResolvedValueOnce(success(chapter()))
        .mockResolvedValueOnce(success(chapter({ revision: intermediate })))
        .mockReturnValueOnce(held.promise)
        .mockResolvedValueOnce(success(chapter({ revision: 3 })));
      vi.stubGlobal("fetch", read);
      const accepted = vi.fn();
      const unmount = vi.fn();
      function Editor({ chapter: snapshot }: ChapterDetailSlotProps): ReactElement {
        const [value, setValue] = useState("");
        useEffect(() => {
          accepted(snapshot.revision);
          return () => {
            unmount();
          };
        }, [snapshot]);
        return createElement("input", {
          "aria-label": "连续刷新草稿",
          value,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
            setValue(event.target.value);
          }
        });
      }
      const { client } = mount(PROJECT, appClient(), { editor: Editor });
      const editor = await screen.findByRole("textbox");
      fireEvent.change(editor, { target: { value: "未保存输入" } });
      let refreshing: Promise<void> | undefined;
      try {
        await act(async () => {
          await client.refetchQueries({ queryKey: qk.chapter(CHAPTER, false) });
          refreshing = client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER) });
        });
        expect(read).toHaveBeenCalledTimes(3);
        expect.soft(editor).toBeInTheDocument();
        expect.soft(editor.closest("section")).toHaveAttribute("inert");
        expect.soft(accepted.mock.calls).toEqual([[1]]);
        expect.soft(unmount).not.toHaveBeenCalled();
        await act(async () => {
          held.resolve(
            outcome === "成功"
              ? success(chapter({ revision: 2 }))
              : failure("system.dependency_unavailable", 503)
          );
          await refreshing;
        });
        if (outcome === "临时失败") {
          await screen.findByText("章节读取失败");
          expect.soft(editor).toBeInTheDocument();
          expect.soft(editor).toHaveValue("未保存输入");
          expect.soft(unmount).not.toHaveBeenCalled();
          fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
        }
        await waitFor(() => {
          expect(accepted).toHaveBeenLastCalledWith(outcome === "成功" ? 2 : 3);
        });
        expect(screen.getByRole("textbox")).toBe(editor);
        expect(editor).toHaveValue("未保存输入");
        expect(editor.closest("section")).not.toHaveAttribute("inert");
      } finally {
        held.resolve(success(chapter()));
        await refreshing;
      }
    }
  );

  it("后台重读时已聚焦的 Portal 编辑框不能继续输入、粘贴、拖放或双击", async () => {
    const held = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(success(chapter())).mockReturnValueOnce(held.promise)
    );
    const command = vi.fn();
    function Editor(): ReactElement {
      const [value, setValue] = useState("已有草稿");
      return createPortal(
        createElement("input", {
          "aria-label": "弹窗正文",
          value,
          onInput: (event: React.SyntheticEvent<HTMLInputElement>) => {
            command("input");
            setValue(event.currentTarget.value);
          },
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
            setValue(event.target.value);
          },
          onBlur: () => {
            command("blur");
          },
          onPaste: () => {
            command("paste");
          },
          onDrop: () => {
            command("drop");
          },
          onDoubleClick: () => {
            command("doubleClick");
          }
        }),
        document.body
      );
    }
    const { client } = mount(PROJECT, appClient(), { editor: Editor });
    const editor = await screen.findByRole("textbox", { name: "弹窗正文" });
    editor.focus();
    expect(editor).toHaveFocus();
    const refreshing = client.refetchQueries({ queryKey: qk.chapter(CHAPTER, false) });
    try {
      await screen.findByText("正在刷新章节信息，操作暂不可用。");
      expect.soft(editor).toHaveAttribute("inert");
      fireEvent.input(editor, { target: { value: "不应接纳" } });
      fireEvent.paste(editor);
      fireEvent.drop(editor);
      fireEvent.doubleClick(editor);
      expect.soft(command).not.toHaveBeenCalled();
      expect.soft(editor).toHaveValue("已有草稿");
      expect.soft(editor).not.toHaveFocus();
    } finally {
      await act(async () => {
        held.resolve(success(chapter({ revision: 2 })));
        await refreshing;
      });
    }
    await waitFor(() => expect(screen.queryByText(/操作暂不可用/u)).not.toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "弹窗正文" })).toBe(editor);
    expect(editor).not.toHaveAttribute("inert");
    fireEvent.input(editor, { target: { value: "恢复输入" } });
    expect(editor).toHaveValue("恢复输入");
    expect(command).toHaveBeenCalledOnce();
  });

  it("后台重读时连槽位通过 portal 渲染的操作也必须暂停", async () => {
    const held = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(success(chapter())).mockReturnValueOnce(held.promise)
    );
    const command = vi.fn();
    function Editor({ interactive }: ChapterDetailSlotProps): ReactElement {
      return createPortal(
        createElement(
          "form",
          {
            "aria-label": "编辑弹窗",
            inert: !interactive,
            onSubmit: (event: React.SyntheticEvent) => {
              event.preventDefault();
              command("submit");
            }
          },
          createElement(
            "button",
            {
              type: "button",
              onClick: () => {
                command("click");
              },
              onPointerDown: () => {
                command("pointer");
              },
              onKeyDown: () => {
                command("key");
              }
            },
            "弹窗操作"
          )
        ),
        document.body
      );
    }
    const { client } = mount(PROJECT, appClient(), { editor: Editor });
    const button = await screen.findByRole("button", { name: "弹窗操作" });
    let refreshing: Promise<void> | undefined;
    try {
      act(() => {
        refreshing = client.refetchQueries({ queryKey: qk.chapter(CHAPTER, false), exact: true });
      });
      await screen.findByText("正在刷新章节信息，操作暂不可用。");
      expect(button.closest("form")).toHaveAttribute("inert");
      fireEvent.pointerDown(button);
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.submit(screen.getByRole("form", { name: "编辑弹窗" }));
      expect(command).not.toHaveBeenCalled();
      await act(async () => {
        held.resolve(success(chapter({ revision: 2 })));
        await refreshing;
      });
      await waitFor(() => {
        expect(screen.queryByText("正在刷新章节信息，操作暂不可用。")).not.toBeInTheDocument();
      });
      fireEvent.click(button);
      expect(button.closest("form")).not.toHaveAttribute("inert");
      expect(command).toHaveBeenCalledOnce();
    } finally {
      held.resolve(success(chapter()));
      await refreshing;
    }
  });

  it.each(["普通重读", "失效后重读"] as const)("元数据%s期间保留槽位状态并暂停交互", async (mode) => {
    const held = deferred<Response>();
    const read = vi.fn().mockResolvedValueOnce(success(chapter())).mockReturnValueOnce(held.promise);
    vi.stubGlobal("fetch", read);
    let mounts = 0;
    let unmounts = 0;
    const snapshots: Readonly<ChapterResource>[] = [];
    function Editor({ chapter: resource }: ChapterDetailSlotProps): ReactElement {
      const [value, setValue] = useState("");
      useEffect(() => {
        mounts += 1;
        return () => {
          unmounts += 1;
        };
      }, []);
      useEffect(() => {
        snapshots.push(resource);
      }, [resource]);
      return createElement("input", {
        "aria-label": `本地草稿 ${resource.revision}`,
        value,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
          setValue(event.target.value);
        }
      });
    }
    const { client } = mount(PROJECT, appClient(), { editor: Editor });
    const authority = renderHook(() => useChapterDetail(PROJECT, CHAPTER, false), {
      wrapper: wrapper(client)
    });
    const editor = await screen.findByRole("textbox", { name: "本地草稿 1" });
    fireEvent.change(editor, { target: { value: "尚未保存的正文" } });
    let refreshing: Promise<void> | undefined;
    try {
      act(() => {
        refreshing =
          mode === "普通重读"
            ? client.refetchQueries({ queryKey: qk.chapter(CHAPTER, false), exact: true })
            : client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER) });
      });
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("textbox", { name: "本地草稿 1" })).toBe(editor);
        expect(editor.closest("section")).toHaveAttribute("inert");
      });
      expect(editor).toHaveValue("尚未保存的正文");
      expect(mounts).toBe(1);
      expect(unmounts).toBe(0);
      expect(snapshots).toHaveLength(1);
      expect(authority.result.current.chapter).toBeNull();
      expect(authority.result.current.isSuccess).toBe(false);
      expect(authority.result.current).toMatchObject({
        status: "pending",
        isPending: true,
        isError: false,
        error: null
      });
      await act(async () => {
        held.resolve(success(chapter({ title: "新标题", revision: 2 })));
        await refreshing;
      });
      await waitFor(() => {
        expect(screen.getByRole("textbox", { name: "本地草稿 2" })).toBe(editor);
        expect(editor.closest("section")).not.toHaveAttribute("inert");
      });
      expect(editor).toHaveValue("尚未保存的正文");
      expect(mounts).toBe(1);
      expect(unmounts).toBe(0);
      expect(snapshots).toHaveLength(2);
      await waitFor(() => {
        expect(authority.result.current.chapter?.revision).toBe(2);
      });
    } finally {
      held.resolve(success(chapter()));
      await refreshing;
      authority.unmount();
    }
  });

  it.each([
    ["auth.session_expired", 401, "登录状态已失效"],
    ["chapter.not_found", 404, "找不到该章节"]
  ] as const)("后台重读返回 %s 后撤销槽位", async (code, status, title) => {
    const held = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(success(chapter())).mockReturnValueOnce(held.promise)
    );
    const { client } = mount();
    await screen.findByRole("heading", { name: "流放诏书" });
    let refreshing: Promise<void> | undefined;
    try {
      act(() => {
        refreshing = client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER) });
      });
      await waitFor(() => {
        expect(screen.getAllByRole("button", { name: /slot/u })).toHaveLength(5);
        expect(screen.getAllByRole("button", { name: /slot/u })[0]?.closest("section")).toHaveAttribute(
          "inert"
        );
      });
      await act(async () => {
        held.resolve(failure(code, status));
        await refreshing;
      });
      expect(await screen.findByText(title)).toBeVisible();
      expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
    } finally {
      held.resolve(failure(code, status));
      await refreshing;
    }
  });

  it("后台重读暂时失败时保留本地草稿，显式重试成功后恢复交互", async () => {
    const held = deferred<Response>();
    const read = vi
      .fn()
      .mockResolvedValueOnce(success(chapter()))
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(success(chapter({ title: "恢复后的章节", revision: 2 })));
    vi.stubGlobal("fetch", read);
    function Editor(): ReactElement {
      const [value, setValue] = useState("");
      return createElement("input", {
        "aria-label": "暂存草稿",
        value,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
          setValue(event.target.value);
        }
      });
    }
    const { client } = mount(PROJECT, appClient(), { editor: Editor });
    const editor = await screen.findByRole("textbox", { name: "暂存草稿" });
    fireEvent.change(editor, { target: { value: "重读失败也不能丢失" } });
    let refreshing: Promise<void> | undefined;
    try {
      act(() => {
        refreshing = client.invalidateQueries({ queryKey: qk.chapterRoot(CHAPTER) });
      });
      await waitFor(() => {
        expect(editor.closest("section")).toHaveAttribute("inert");
      });
      await act(async () => {
        held.resolve(failure("system.dependency_unavailable", 503));
        await refreshing;
      });
      expect(await screen.findByText("章节读取失败")).toBeVisible();
      expect(screen.getByRole("textbox", { name: "暂存草稿" })).toBe(editor);
      expect(editor).toHaveValue("重读失败也不能丢失");
      expect(editor.closest("section")).toHaveAttribute("inert");
      fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
      expect(await screen.findByRole("heading", { name: "恢复后的章节" })).toBeVisible();
      expect(screen.getByRole("textbox", { name: "暂存草稿" })).toBe(editor);
      expect(editor).toHaveValue("重读失败也不能丢失");
      expect(editor.closest("section")).not.toHaveAttribute("inert");
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      held.resolve(failure("system.dependency_unavailable", 503));
      await refreshing;
    }
  });

  it.each([
    ["BACKLOG", null, "待创作", "非生成态"],
    ["DRAFTING", "streaming", "生成草稿", "正在生成"],
    ["DRAFTING", "paused", "生成草稿", "生成已暂停"],
    ["DRAFTING", "done", "生成草稿", "生成完成"],
    ["REVIEWING", null, "审核中", "非生成态"],
    ["REVIEWING", "done", "审核中", "生成完成"],
    ["USER_REVIEW", null, "待作者审核", "非生成态"],
    ["APPROVED", null, "已通过", "非生成态"],
    ["BLOCKED", null, "已阻塞", "非生成态"]
  ] as const)("%s / %s 展示同一资源和所有显式槽位", async (status, draftSubstate, label, draftLabel) => {
    const resource = chapter({
      status,
      draft_substate: draftSubstate,
      git_ref: status === "BACKLOG" ? null : "abcdef0",
      has_unpublished_draft: status === "DRAFTING",
      draft_updated_at: status === "DRAFTING" ? DATE : null,
      ...(status === "REVIEWING"
        ? {
            auto_review: {
              status: "queued" as const,
              request_id: REQUEST,
              source: "writer_generated" as const
            }
          }
        : {})
    });
    const reads: string[] = [];
    vi.stubGlobal("fetch", (input: string) => {
      reads.push(input);
      return Promise.resolve(success(resource));
    });
    const { publisher } = mount();
    expect(await screen.findByRole("heading", { name: "流放诏书" })).toBeVisible();
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.getByText(VOLUME)).not.toBeVisible();
    expect(publisher.register).toHaveBeenLastCalledWith({
      generationStatus:
        draftSubstate === null ? (status === "BACKLOG" ? "尚未开始" : "未在生成") : draftLabel,
      recentSaveStatus:
        status === "DRAFTING" ? "有云端草稿" : status === "BACKLOG" ? "尚无正文" : "已有正式版"
    });
    fireEvent.click(screen.getByText("章节概况"));
    expect(screen.getByText(draftLabel)).toBeVisible();
    expect(screen.getByText(VOLUME)).toBeVisible();
    expect(screen.getAllByRole("button", { name: `slot ${PROJECT} ${CHAPTER}` })).toHaveLength(5);
    expect(reads).toEqual([`/api/v1/chapters/${CHAPTER}?include_content=false`]);
  });

  it("默认基座不渲染下游操作或正文，返回链接指向本项目章节列表", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(success(chapter())));
    mount(PROJECT, appClient(), {});
    expect(await screen.findByRole("heading", { name: "流放诏书" })).toBeVisible();
    expect(screen.getByRole("link", { name: "返回章节列表" })).toHaveAttribute(
      "href",
      `/projects/${PROJECT}/chapters`
    );
    expect(screen.queryByRole("button", { name: /生成|审核|编辑|恢复/u })).not.toBeInTheDocument();
  });

  it("初始加载不开放槽位", async () => {
    const held = deferred<Response>();
    vi.stubGlobal("fetch", () => held.promise);
    mount();
    expect(screen.getByText("正在读取章节")).toBeVisible();
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
    await act(async () => {
      held.resolve(success(chapter()));
      await Promise.resolve();
    });
    expect(await screen.findByRole("heading", { name: "流放诏书" })).toBeVisible();
  });

  it.each([
    ["auth.session_expired", 401, "登录状态已失效"],
    ["chapter.not_found", 404, "找不到该章节"],
    ["system.dependency_unavailable", 503, "章节读取失败"]
  ] as const)("%s 关闭全部槽位", async (code, status, title) => {
    vi.stubGlobal("fetch", () => Promise.resolve(failure(code, status)));
    mount();
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
  });

  it.each([
    { ...chapter(), project_id: OTHER },
    { ...chapter(), id: OTHER_CHAPTER },
    { ...chapter(), status: "FUTURE" },
    { ...chapter(), draft_substate: "future" },
    { ...chapter(), draft_substate: "streaming" },
    { ...chapter(), status: "DRAFTING", draft_substate: null },
    { ...chapter(), git_ref: "" },
    { ...chapter(), status: "APPROVED", draft_substate: "paused" },
    { ...chapter(), status: "REVIEWING" }
  ])("错误项目、身份、状态或审核摘要均关闭槽位 %#", async (resource) => {
    vi.stubGlobal("fetch", () => Promise.resolve(success(resource)));
    mount();
    await waitFor(() => {
      expect(screen.queryByText("正在读取章节")).not.toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /slot/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "流放诏书" })).not.toBeInTheDocument();
    expect(screen.getByText(resource.project_id === OTHER ? "找不到该章节" : "章节读取失败")).toBeVisible();
  });

  it("详情读取失败后可显式重试，但失败阶段不显示旧槽位", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(failure("system.dependency_unavailable", 503))
      .mockResolvedValueOnce(success(chapter()));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    expect(await screen.findByText("章节读取失败")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByRole("heading", { name: "流放诏书" })).toBeVisible();
    expect(screen.getAllByRole("button", { name: `slot ${PROJECT} ${CHAPTER}` })).toHaveLength(5);
  });
});
