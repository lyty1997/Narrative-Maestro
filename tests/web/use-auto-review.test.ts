// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证自动审核观察随详情挂载、请求变化、跨页切换及浏览器恢复正确换代。
 */

import { QueryClientProvider, focusManager, onlineManager } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { useAutoReview } from "../../apps/web/src/features/auto-review/use-auto-review.ts";
import {
  readFreshChapterDetail,
  useChapterDetail,
  type ChapterRoute
} from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import {
  CHAPTER,
  PROJECT,
  OTHER,
  TASK,
  EVENT,
  writerReviewing,
  writerReviewed,
  writerChapter
} from "../helpers/writer-fixture.ts";
import { writerFetch, writerJson } from "../helpers/writer-stream.ts";

setupChapterBrowser();
const route = { projectId: PROJECT, chapterId: CHAPTER };
const queued = writerReviewing();
const second = writerReviewing({
  revision: 8,
  auto_review: { status: "running", task_id: TASK, source: "author_publish", request_id: EVENT }
});
let client: ReturnType<typeof createAppQueryClient>;
beforeEach(() => {
  vi.useFakeTimers();
  client = createAppQueryClient("server");
});
afterEach(() => {
  client.clear();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
});
async function advance(ms = 1) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
function visibility(hidden: boolean) {
  vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    focusManager.setFocused(!hidden);
  });
}
function mount(serve: Parameters<typeof writerFetch>[0]) {
  const { fetcher, requests } = writerFetch(serve);
  vi.stubGlobal("fetch", fetcher);
  const view = renderHook(
    ({ projectId, chapterId }: ChapterRoute) => {
      const detail = useChapterDetail(projectId, chapterId, false);
      const chapter = detail.chapter ?? detail.retainedChapter;
      const observation = useAutoReview({
        projectId,
        chapter: chapter ?? writerChapter({ id: chapterId, project_id: projectId }),
        interactive: !!detail.chapter
      });
      return { detail, ...observation };
    },
    {
      initialProps: route,
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(StrictMode, null, createElement(QueryClientProvider, { client }, children))
    }
  );
  return { ...view, requests };
}
async function start(serve: Parameters<typeof writerFetch>[0]) {
  // 预热一次权威详情，StrictMode 的布局重放不能把它变成两次自动刷新。
  vi.stubGlobal("fetch", () => Promise.resolve(writerJson(queued)));
  await readFreshChapterDetail(client, route, false, new AbortController().signal);
  const view = mount(serve);
  await advance();
  return view;
}

describe("#249 详情和观察周期", () => {
  it("StrictMode + 真实 QueryClient 挂载一次；过期后焦点和网络恢复不会旁路观察窗口", async () => {
    const view = await start(() => writerJson(queued));
    expect(view.requests).toHaveLength(1);
    expect(view.result.current.state.kind).toBe("queued");
    visibility(true);
    await advance(305_000);
    expect(view.requests).toHaveLength(1);
    expect(view.result.current.progress?.phase).toBe("hidden");
    visibility(false);
    await advance(10);
    expect(view.requests).toHaveLength(2);
    expect(view.result.current.progress?.phase).toBe("refresh_paused");
    const refresh = view.result.current.refresh;
    expect(refresh).toBeTypeOf("function");
    await advance(16_000);
    visibility(true);
    visibility(false);
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await advance(16_000);
    expect(view.requests).toHaveLength(2);
    act(() => {
      refresh?.();
      refresh?.();
    });
    await advance(60_000);
    expect(view.requests).toHaveLength(3);
    view.unmount();
    refresh?.();
    await advance(900_000);
    expect(view.requests).toHaveLength(3);
    const fresh = await start(() => writerJson(queued));
    await advance(1000);
    expect(fresh.requests).toHaveLength(2);
  });
  it("观察得到 B 后立即新开窗口，B 同一请求的阶段变化不重复开窗", async () => {
    const view = await start(() => writerJson(second));
    await advance(10);
    expect(view.requests).toHaveLength(2);
    expect(view.result.current.state).toMatchObject({ requestId: EVENT, kind: "running" });
    await advance(1000);
    expect(view.requests).toHaveLength(3);
    expect(view.result.current.progress?.phase).toBe("active");
  });
  it.each(["project", "chapter", "unmount"] as const)(
    "%s 切换先释放旧请求，晚到的数据不能触发交接",
    async (mode) => {
      let resolve!: (value: Response) => void;
      const pending = new Promise<Response>((done) => {
        resolve = done;
      });
      const view = await start((path) =>
        path.includes(CHAPTER) ? pending : writerJson(writerChapter({ id: TASK }))
      );
      const request = view.requests[0];
      expect(request?.init.signal?.aborted).toBe(false);
      if (mode === "unmount") view.unmount();
      else view.rerender(mode === "project" ? { ...route, projectId: OTHER } : { ...route, chapterId: TASK });
      await advance();
      expect(request?.init.signal?.aborted).toBe(true);
      resolve(writerJson(writerReviewed()));
      await advance(400_000);
      expect(client.getQueryData(qk.chapter(CHAPTER, false))).toEqual(queued);
      expect(view.requests).toHaveLength(mode === "chapter" ? 2 : 1);
      if (mode === "chapter") expect(view.result.current.detail.chapter?.id).toBe(TASK);
    }
  );
  it("基座替代在途请求但仍返回同一身份，旧 GET 无权提早结束窗口", async () => {
    let reply!: (value: Response) => void;
    const delayed = new Promise<Response>((done) => {
      reply = done;
    });
    let count = 0;
    const view = await start(() => (++count === 1 ? delayed : writerJson(queued)));
    await act(async () => {
      await view.result.current.detail.refetch();
    });
    await advance(10);
    expect(view.requests[0]?.init.signal?.aborted).toBe(true);
    reply(writerJson(writerReviewed()));
    await advance(1000);
    expect(view.requests).toHaveLength(3);
    expect(view.result.current.progress?.phase).toBe("active");
    expect(view.result.current.detail.chapter).toEqual(queued);
  });
  it("手工单读在断网时显式结算，不在恢复网络后补发", async () => {
    let offline = false;
    const view = await start(() => {
      if (offline) throw new TypeError("offline");
      return writerJson(queued);
    });
    await advance(300_000);
    offline = true;
    act(() => {
      onlineManager.setOnline(false);
      view.result.current.refresh?.();
    });
    await advance(100);
    expect(view.requests).toHaveLength(24);
    expect(view.result.current.progress?.phase).toBe("refresh_paused");
    expect(view.result.current.progress?.error).toBeTruthy();
    offline = false;
    act(() => {
      onlineManager.setOnline(true);
    });
    await advance(10_000);
    expect(view.requests).toHaveLength(24);
  });
  it("暂停后手工单读失败，基座重读同一请求成功时清除旧错误且不重开定时器", async () => {
    let offline = false;
    const view = await start(() => {
      if (offline) throw new TypeError("offline");
      return writerJson(queued);
    });
    await advance(300_000);
    offline = true;
    act(() => {
      view.result.current.refresh?.();
    });
    await advance(10);
    expect(view.result.current.progress?.error).toBeTruthy();
    expect(view.result.current.detail.retainedChapter).toEqual(queued);
    offline = false;
    await act(async () => {
      await view.result.current.detail.refetch();
    });
    await advance(120_000);
    expect(view.result.current.progress?.phase).toBe("refresh_paused");
    expect(view.result.current.progress?.error).toBeUndefined();
    expect(view.result.current.refresh).toBeTypeOf("function");
    expect(view.requests).toHaveLength(25);
  });
  it("保留的摘要不会重开窗口，交接只提交一次当前报告", async () => {
    let current = queued;
    const view = await start(() => writerJson(current));
    current = writerReviewed();
    await advance(1000);
    await advance(10);
    expect(view.result.current).toMatchObject({
      detail: { chapter: current },
      state: { kind: "hidden" },
      progress: null
    });
    await advance(320_000);
    expect(view.requests).toHaveLength(2);
  });
});
