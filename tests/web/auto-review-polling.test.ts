/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过实际章节查询、受控可见性和时钟验证自动审核只读观察窗口。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient, queryInvalidationGeneration } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import {
  readCurrentChapterDetail,
  readFreshChapterDetail
} from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import {
  observeAutoReview,
  type AutoReviewProgress
} from "../../apps/web/src/features/auto-review/polling.ts";
import {
  CHAPTER,
  EVENT,
  OTHER,
  PROJECT,
  TASK,
  writerReviewed,
  writerReviewing
} from "../helpers/writer-fixture.ts";
import { writerFailure, writerFetch, writerJson } from "../helpers/writer-stream.ts";

const route = { projectId: PROJECT, chapterId: CHAPTER };
const metadata = qk.chapter(CHAPTER, false);
const body = qk.chapter(CHAPTER, true);
const list = qk.chapters(PROJECT);
const queued = writerReviewing();
const running = { source: "writer_generated", request_id: OTHER, status: "running", task_id: TASK } as const;
const failed = writerReviewing({
  auto_review: { ...running, status: "failed", error_code: "system.unknown", params: {} }
});
const second = writerReviewing({ revision: 8, auto_review: { ...running, request_id: EVENT } });

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class Page extends EventTarget {
  hidden = false;
  change(hidden: boolean): void {
    this.hidden = hidden;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

let owner: ReturnType<typeof createSessionQueryClientOwner>;
let client: ReturnType<typeof createAppQueryClient>;
let page: Page;
const cleanups: (() => void)[] = [];
beforeEach(async () => {
  vi.useFakeTimers();
  page = new Page();
  owner = createSessionQueryClientOwner(() => createAppQueryClient("server"));
  client = owner.getSnapshot().client;
  vi.stubGlobal("fetch", () => Promise.resolve(writerJson(queued)));
  await readFreshChapterDetail(client, route, false, new AbortController().signal);
});
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) dispose();
  client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function advance(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}
function mount(serve: Parameters<typeof writerFetch>[0] = () => writerJson(queued), requestId = OTHER) {
  const { fetcher, requests } = writerFetch(serve);
  vi.stubGlobal("fetch", fetcher);
  const updates: AutoReviewProgress[] = [];
  const observation = observeAutoReview(
    client,
    route,
    requestId,
    (next) => {
      updates.push(next);
    },
    page
  );
  cleanups.push(observation.dispose);
  return { ...observation, requests, updates, last: () => updates.at(-1) };
}

function assertMetadataOnly(requests: ReturnType<typeof writerFetch>["requests"]): void {
  expect(requests.length).toBeGreaterThan(0);
  for (const { path, init } of requests) {
    expect(path).toBe(`/api/v1/chapters/${CHAPTER}?include_content=false`);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).has("Idempotency-Key")).toBe(false);
  }
}

describe("#249 同一自动审核请求只串行观察五分钟", () => {
  it("从 queued 经 running 到 retrying 沿用原窗口，截止后一次点击只有一次 GET", async () => {
    const times: number[] = [];
    const o = mount(() => {
      times.push(performance.now() / 1000);
      return writerJson(
        times.length === 1
          ? queued
          : writerReviewing({
              auto_review: { ...running, status: times.length === 2 ? "running" : "retrying" }
            })
      );
    });
    await advance(299999);
    expect(times).toEqual([0, 1, 3, 7, 15, ...Array.from({ length: 18 }, (_, i) => 30 + i * 15)]);
    expect(o.last()?.phase).toBe("active");
    await advance(1);
    expect(o.last()?.phase).toBe("refresh_paused");
    expect(vi.getTimerCount()).toBe(0);
    await advance(120_000);
    o.refresh();
    o.refresh();
    await advance(305_000);
    expect(times).toHaveLength(24);
    expect(times.at(-1)).toBe(420);
    expect(o.last()?.phase).toBe("refresh_paused");
    expect(client.getQueryData(body)).toBeUndefined();
    assertMetadataOnly(o.requests);
  });
  it("慢请求跨过多个 tick 与重复 visible 只占一个位置，截止会释放卡住的读取", async () => {
    const slow = pendingResponse();
    const o = mount(() => slow.promise);
    await advance(29_000);
    page.change(false);
    page.change(false);
    o.refresh();
    await advance(270_999);
    expect(o.last()?.phase).toBe("loading");
    expect(o.requests).toHaveLength(1);
    expect(o.requests[0]?.init.signal?.aborted).toBe(false);
    await advance(1);
    expect(o.last()?.phase).toBe("refresh_paused");
    expect(o.requests[0]?.init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    slow.resolve(writerJson(writerReviewed()));
    await advance();
    expect(readCurrentChapterDetail(client, route, false)).toEqual(queued);
    expect(o.last()?.phase).toBe("refresh_paused");
  });
  it("隐藏时释放请求，恢复时立即读并接续原来的退避与绝对截止", async () => {
    const slow = pendingResponse();
    let i = 0;
    const o = mount(() => (++i === 2 ? slow.promise : writerJson(queued)));
    await advance(1100);
    page.change(true);
    await advance(290_000);
    expect(o.requests[1]?.init.signal?.aborted).toBe(true);
    expect(o.last()?.phase).toBe("hidden");
    expect(vi.getTimerCount()).toBe(0);
    page.change(false);
    await advance();
    expect(o.requests).toHaveLength(3);
    slow.resolve(writerJson(failed));
    await advance(1999);
    expect(o.requests).toHaveLength(3);
    await advance(1);
    expect(o.requests).toHaveLength(4);
    await advance(6900);
    expect(o.last()?.phase).toBe("refresh_paused");
    expect(readCurrentChapterDetail(client, route, false)).toEqual(queued);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("系统时钟回拨不能延长五分钟观察窗口", async () => {
    const o = mount();
    await advance(1000);
    vi.setSystemTime(Date.now() - 60_000);
    await advance(335_000);
    expect(o.last()?.phase).toBe("refresh_paused");
    expect(o.requests).toHaveLength(23);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("设备休眠时单调时钟停走，恢复时仍只补读一次", async () => {
    const o = mount();
    await advance(10);
    page.change(true);
    vi.setSystemTime(Date.now() + 3600_000);
    page.change(false);
    await advance(10);
    expect(o.requests).toHaveLength(2);
    expect(o.last()?.phase).toBe("refresh_paused");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("挂载即隐藏并跨越截止后只读一次，后续可见性变化不重开自动窗口", async () => {
    page.hidden = true;
    const o = mount();
    await advance(900_000);
    expect(o.requests).toHaveLength(0);
    expect(o.last()?.phase).toBe("hidden");
    page.change(false);
    await advance(20_000);
    expect(o.requests).toHaveLength(1);
    expect(o.last()?.phase).toBe("refresh_paused");
    page.change(true);
    page.change(false);
    await advance(900_000);
    expect(o.requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("同路由请求替换与 A 的迟到终态不会回写 B，旧刷新回调不可再用", async () => {
    const slow = pendingResponse();
    const a = mount(() => slow.promise);
    await advance();
    vi.stubGlobal("fetch", () => Promise.resolve(writerJson(second)));
    await readFreshChapterDetail(client, route, false, new AbortController().signal);
    expect(a.requests[0]?.init.signal?.aborted).toBe(true);
    const b = mount(() => writerJson(second), EVENT);
    const end = a.updates.length;
    await advance();
    a.refresh();
    slow.resolve(writerJson(writerReviewed({ revision: 10 })));
    await advance(3000);
    expect(a.updates).toHaveLength(end);
    expect(b.requests).toHaveLength(3);
    expect(readCurrentChapterDetail(client, route, false)).toEqual(second);
    expect(b.last()?.phase).toBe("active");
    assertMetadataOnly(b.requests);
  });
  it("同一身份被另一个读取方取消后接手，不丢下一次刷新", async () => {
    const delayed = pendingResponse();
    let times = 0;
    const o = mount(() => (++times === 1 ? delayed.promise : writerJson(queued)));
    await advance(20);
    await readFreshChapterDetail(client, route, false, new AbortController().signal);
    delayed.resolve(writerJson(writerReviewed()));
    await advance(1010);
    expect(o.requests).toHaveLength(3);
    expect(o.last()?.phase).toBe("active");
    expect(readCurrentChapterDetail(client, route, false)).toEqual(queued);
  });
  it.each(["dispose", "session"] as const)(
    "%s 清理监听和在途请求，迟到响应与旧命令不重新建窗",
    async (reason) => {
      const add = vi.spyOn(page, "addEventListener"),
        remove = vi.spyOn(page, "removeEventListener");
      const delayed = pendingResponse();
      const o = mount(() => delayed.promise);
      await advance();
      const seen = o.updates.length;
      if (reason === "session") owner.rotateSession();
      else o.dispose();
      o.dispose();
      page.change(true);
      page.change(false);
      o.refresh();
      delayed.resolve(writerJson(second));
      await advance(600_000);
      expect(o.requests[0]?.init.signal?.aborted).toBe(true);
      expect(o.requests).toHaveLength(1);
      expect(o.updates).toHaveLength(seen);
      expect(remove.mock.calls).toEqual(add.mock.calls);
      expect(add).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(client.getQueryData(metadata)).toEqual(reason === "session" ? undefined : queued);
    }
  );
});

describe("#249 授权、异常与无写交接", () => {
  it.each([
    ["401", () => writerFailure("auth.session_expired", 401)],
    ["404", () => writerFailure("chapter.not_found", 404)],
    ["invalid", () => writerJson({ ...queued, auto_review: { status: "running" } })],
    ["project", () => writerJson(writerReviewing({ project_id: EVENT }))],
    ["chapter", () => writerJson(writerReviewing({ id: EVENT }))],
    ["body", () => writerJson({ ...queued, content_markdown: "正文" })],
    ["failed", () => writerJson(failed)],
    ["legacy", () => writerJson(writerReviewing({ auto_review: { status: "legacy_unresolved" } }))]
  ] as const)("%s 立即停止并拒绝旧按钮", async (_, reply) => {
    const remove = vi.spyOn(page, "removeEventListener");
    const o = mount(reply);
    await advance();
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledOnce();
    o.refresh();
    page.change(true);
    page.change(false);
    await advance(660_000);
    expect(o.requests).toHaveLength(1);
    assertMetadataOnly(o.requests);
  });
  it("交接提交期间再次显式失效时，不把新一代当成自己产生的失效", async () => {
    const entry = client.getQueryCache().find({ queryKey: metadata });
    if (!entry) throw new Error("缺少元数据查询");
    let collided = false;
    const stop = client.getQueryCache().subscribe((event) => {
      if (
        !collided &&
        event.query === entry &&
        event.type === "updated" &&
        event.action.type === "invalidate"
      ) {
        collided = true;
        void client.invalidateQueries({ queryKey: metadata, exact: true, refetchType: "none" });
      }
    });
    try {
      const o = mount(() => writerJson(writerReviewed()));
      await advance(600_000);
      expect(collided).toBe(true);
      expect(o.requests).toHaveLength(1);
      expect(readCurrentChapterDetail(client, route, false)).toBeUndefined();
      expect(client.getQueryData(metadata)).toEqual(queued);
      expect(client.getQueryState(metadata)?.error?.message).toContain("失效");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop();
    }
  });
  it("纯网络失败沿用一次相同 trace 的 query retry，下一轮单独读取并解除错误", async () => {
    let n = 0;
    const o = mount(() => {
      if (++n <= 2) throw new TypeError("offline");
      return writerJson(queued);
    });
    await advance(1000);
    expect(o.last()?.phase).toBe("error");
    expect(o.requests).toHaveLength(2);
    await advance(1000);
    expect(o.last()?.phase).toBe("active");
    const traces = o.requests.map((r) => new Headers(r.init.headers).get("x-trace-id"));
    expect(traces[0]).toBeTruthy();
    expect(traces[1]).toBe(traces[0]);
    expect(traces[2]).not.toBe(traces[1]);
    assertMetadataOnly(o.requests);
  });
  it("手工刷新遇到断网也不自动重发", async () => {
    let offline = false;
    const o = mount(() => {
      if (offline) throw new TypeError("掉线");
      return writerJson(queued);
    });
    await advance(300_000);
    offline = true;
    o.refresh();
    await advance(300_000);
    expect(o.requests).toHaveLength(24);
    expect(o.last()?.phase).toBe("refresh_paused");
    expect(o.last()?.error).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
    assertMetadataOnly(o.requests);
  });
  it.each(["USER_REVIEW", "APPROVED", "REVISING", "BLOCKED"] as const)(
    "%s 直接交接，旧正文和列表失效，元数据由同一 GET 更新",
    async (status) => {
      const current = writerReviewed({ status, revision: status === "USER_REVIEW" ? 6 : 7 });
      const before = client.getQueryCache().find({ queryKey: metadata });
      if (!before) throw new Error("元数据未就绪");
      const generation = queryInvalidationGeneration(client, before);
      client.setQueryData(body, { ...queued, content_markdown: "旧正文" });
      client.setQueryData(list, []);
      client.setQueryData(qk.chapters(EVENT), []);
      const o = mount(() => writerJson(current));
      await advance(600_000);
      expect(o.requests).toHaveLength(1);
      expect(queryInvalidationGeneration(client, before)).toBe(Number(generation) + 1);
      expect(readCurrentChapterDetail(client, route, false)).toEqual(current);
      expect(client.getQueryState(body)?.isInvalidated).toBe(true);
      expect(client.getQueryState(list)?.isInvalidated).toBe(true);
      expect(client.getQueryState(qk.chapters(EVENT))?.isInvalidated).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      assertMetadataOnly(o.requests);
    }
  );
});
