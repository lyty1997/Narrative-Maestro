// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从真实章节页面验证请求阶段、同键恢复、读取身份与跨页面缓存准入。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { readCurrentChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { useChapterList } from "../../apps/web/src/features/chapters/use-chapter-list.ts";
import { mountChapterWorkspace, pageReply, setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import {
  CHAPTER,
  OTHER,
  PROJECT,
  writerChapter,
  writerOperation,
  writerReviewed,
  writerReviewing,
  writerRule
} from "../helpers/writer-fixture.ts";
import {
  pendingStream,
  writerFailure,
  writerJson,
  writerStream,
  writerSuccess
} from "../helpers/writer-stream.ts";

vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({
  useAuthSession: () => ({
    registerMemoryConsumer: () => () => undefined,
    state: { kind: "authenticated", session: { user: { timezone: "Asia/Shanghai" } } }
  })
}));
setupChapterBrowser();

const route = { chapterId: CHAPTER, projectId: PROJECT };
const metadata = qk.chapter(CHAPTER, false);
const body = qk.chapter(CHAPTER, true);
const streaming = writerChapter({ status: "DRAFTING", draft_substate: "streaming", revision: 3 });
const paused = writerChapter({ ...streaming, draft_substate: "paused", revision: 4 });
const published = writerReviewed({ revision: 7, git_ref: "b".repeat(40) });
const start = () => screen.findByRole("button", { name: "生成章节" });
const resume = () => screen.getByRole("button", { name: "继续对账" });
const advance = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function interruptedJson(status: number): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new TypeError("socket closed"));
      }
    }),
    { status, headers: { "content-type": "application/json" } }
  );
}

function success(init: RequestInit): Response {
  const traceId = new Headers(init.headers).get("x-trace-id");
  if (!traceId) throw new Error("缺少操作 trace");
  const op = writerOperation();
  return writerStream(...writerSuccess({ ...op, identity: { ...op.identity, traceId } }));
}

function interceptCsrf(serve: (init: RequestInit) => Response | Promise<Response>): void {
  const transport = globalThis.fetch;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) =>
    path === "/api/auth/csrf" ? serve(init) : transport(path, init)
  );
}

type Serve = Parameters<typeof mountChapterWorkspace>[0];
async function page(serve: Serve) {
  let ready = false;
  const view = await mountChapterWorkspace((path, init) => {
    if (path.includes("/rules?")) return pageReply([writerRule()]);
    return ready ? serve(path, init) : writerJson(writerChapter());
  });
  const button = await start();
  ready = true;
  const { requests } = view;
  const initial = requests.length;
  const reads = () => requests.slice(initial).filter((r) => r.path.includes("include_content"));
  const posts = () => requests.filter((r) => r.init.method === "POST");
  return { ...view, button, reads, posts };
}
function checkIdentity(posts: { init: RequestInit }[]): void {
  const first = posts[0]?.init;
  expect(first?.body).toBeTruthy();
  for (const { init } of posts) {
    expect(init.body).toBe(first?.body);
    for (const key of ["idempotency-key", "x-trace-id"]) {
      const actual = new Headers(init.headers).get(key);
      expect(actual).toBeTruthy();
      expect(actual).toBe(new Headers(first?.headers).get(key));
    }
  }
}

describe("生成请求是否真正出站", () => {
  it.each(["chapter", "rule", "sleep"] as const)(
    "首次令牌等待中 %s 变化，出站前重新核对，不能发送原请求或替换请求",
    async (change) => {
      const gate = deferred();
      const { button, client, posts } = await page((_, init) =>
        init.method === "POST" ? writerFailure("chapter.streaming_locked", 423) : writerJson(streaming)
      );
      interceptCsrf(() => gate.promise);
      vi.useFakeTimers();
      fireEvent.click(button);
      await advance();
      expect(screen.getByText("正在连接生成服务")).toBeVisible();
      await act(async () => {
        if (change === "sleep") vi.setSystemTime(Date.now() + 60_000);
        else if (change === "chapter") await client.refetchQueries({ queryKey: metadata });
        else await client.invalidateQueries({ queryKey: qk.rulesRoot(PROJECT), refetchType: "none" });
        gate.resolve(writerJson({ csrf_token: "test" }));
      });
      await advance(100);
      expect(posts()).toHaveLength(0);
      expect(screen.queryByText(/正在连接生成服务|可继续核对同一任务/u)).toBeNull();
      if (change === "chapter") expect(screen.getByText(/正在后台生成/u)).toBeVisible();
      else expect(screen.getByRole("button", { name: "生成章节" })).toBeEnabled();
    }
  );

  it.each(["offline", "timeout", "refresh"] as const)("CSRF %s 后恢复网络不会自动首次生成", async (mode) => {
    let online = false;
    const token = deferred();
    let calls = 0;
    let waiting: AbortSignal | null | undefined;
    const { button, posts, reads } = await page((_, init) => {
      if (init.method === "POST")
        return online
          ? writerFailure("chapter.streaming_locked", 423)
          : writerFailure("auth.csrf_invalid", 403);
      return writerJson(writerChapter());
    });
    interceptCsrf((init) => {
      calls++;
      if (online || (mode === "refresh" && calls === 1)) return writerJson({ csrf_token: "test" });
      if (mode === "timeout") {
        waiting = init.signal;
        return token.promise;
      }
      throw new TypeError("offline");
    });
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(30_001);
    const aborted = waiting?.aborted;
    online = true;
    token.resolve(writerJson({ csrf_token: "late" }));
    await advance(120_000);
    if (mode === "timeout") expect(aborted).toBe(true);
    expect(posts()).toHaveLength(mode === "refresh" ? 1 : 0);
    expect(reads()).toHaveLength(0);
    expect(screen.queryByText(/正在核对后台|继续对账/u)).toBeNull();
    const retry = screen.getByRole("button", { name: "生成章节" });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    await advance();
    expect(posts()).toHaveLength(mode === "refresh" ? 2 : 1);
    expect(screen.getByText(/章节正在生成中/u)).toBeVisible();
  });

  it.each(["blocked", "offline"] as const)("结果未知后 CSRF %s 保留身份并等待显式继续", async (mode) => {
    let sent = 0;
    let recovered = false;
    const { button, posts, reads } = await page((path, init) => {
      if (init.method === "POST") {
        if (++sent === 1) return writerStream();
        if (!recovered) return writerFailure("auth.csrf_invalid", 403);
        return success(init);
      }
      return writerJson(
        !recovered
          ? paused
          : { ...writerReviewed(), ...(path.endsWith("true") ? { content_markdown: "已找回" } : {}) }
      );
    });
    let loads = 0;
    interceptCsrf(() => {
      if (++loads > 1 && mode === "offline" && !recovered) throw new TypeError("offline");
      return writerJson({ csrf_token: "test" });
    });
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(300_010);
    expect(posts()).toHaveLength(mode === "blocked" ? 3 : 2);
    expect(screen.queryByRole("button", { name: /重新生成|重新读取章节/u })).toBeNull();
    const count = reads().length;
    recovered = true;
    fireEvent.click(resume());
    await advance(200);
    expect(reads()[count]?.path).toContain("=false");
    expect(screen.getByText("已找回")).toBeVisible();
    checkIdentity(posts());
  });

  it("同键重放的 CSRF 补取跨过休眠截止，只在显式继续后发送", async () => {
    const gate = deferred();
    let tokens = 0;
    let recovered = false;
    let sent = 0;
    const { button, posts, reads } = await page((path, init) => {
      if (init.method === "POST") {
        if (++sent === 1) return writerStream();
        return recovered ? success(init) : writerFailure("auth.csrf_invalid", 403);
      }
      if (!recovered) return writerJson(paused);
      return writerJson(path.endsWith("true") ? { ...published, content_markdown: "恢复后版本" } : published);
    });
    interceptCsrf(() => (++tokens === 1 ? writerJson({ csrf_token: "first" }) : gate.promise));
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance();
    expect(tokens).toBe(2);
    expect(posts()).toHaveLength(2);
    recovered = true;
    vi.setSystemTime(Date.now() + 30 * 60_000);
    gate.resolve(writerJson({ csrf_token: "second" }));
    await advance(100);
    expect(posts()).toHaveLength(2);
    expect(reads()).toHaveLength(1);
    fireEvent.click(resume());
    await advance(200);
    expect(reads()[1]?.path).toContain("=false");
    expect(screen.getByText("恢复后版本")).toBeVisible();
    expect(posts()).toHaveLength(3);
    checkIdentity(posts());
  });

  it.each(["timeout", "interrupted-body"] as const)(
    "POST %s 后先读元数据，旧请求释放后同键结算",
    async (mode) => {
      const late = deferred();
      const stream = pendingStream();
      let sent = 0;
      const { button, posts, reads } = await page((path, init) => {
        if (init.method === "POST") {
          if (++sent > 1) return success(init);
          if (mode === "timeout") return late.promise;
          return interruptedJson(502);
        }
        return writerJson(
          sent === 1
            ? paused
            : { ...writerReviewed(), ...(path.endsWith("true") ? { content_markdown: "正式结果" } : {}) }
        );
      });
      vi.useFakeTimers();
      fireEvent.click(button);
      await advance(mode === "timeout" ? 30_001 : 0);
      const read = reads()[0];
      const before = posts().length;
      const aborted = posts()[0]?.init.signal?.aborted;
      if (mode === "timeout") late.resolve(stream.response);
      else stream.source.close();
      await advance(1500);
      expect(read?.path).toContain("include_content=false");
      if (mode === "timeout") {
        expect(aborted).toBe(true);
        expect(before).toBe(1);
        expect(stream.cancelled).toHaveLength(1);
        expect(stream.stream.locked).toBe(false);
      }
      expect(screen.getByText("正式结果")).toBeVisible();
      expect(posts()).toHaveLength(2);
      checkIdentity(posts());
    }
  );

  it("握手后立即离页不主动读列表，缓存期内返回也要重新读取所在项目", async () => {
    const stream = pendingStream();
    let sent = false;
    let listReads = 0;
    const { button, client, rendered } = await page((path, init) => {
      if (init.method === "POST") {
        sent = true;
        return stream.response;
      }
      if (path.includes("/chapters?")) {
        listReads++;
        return pageReply([sent ? streaming : writerChapter()], 50);
      }
      return writerJson(writerChapter());
    });
    const list = () =>
      renderHook(() => useChapterList(PROJECT), {
        wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children)
      });
    const before = list();
    await waitFor(() => {
      expect(before.result.current.chapters[0]?.status).toBe("BACKLOG");
    });
    before.unmount();
    client.setQueryData(qk.chapters(OTHER), []);
    fireEvent.click(button);
    await screen.findByRole("button", { name: "停止接收" });
    rendered.unmount();
    expect(listReads).toBe(1);
    expect(client.getQueryState(qk.chapters(OTHER))?.isInvalidated).toBe(false);
    const after = list();
    await waitFor(() => {
      expect(after.result.current.chapters[0]).toMatchObject({
        status: "DRAFTING",
        draft_substate: "streaming"
      });
    });
    expect(listReads).toBe(2);
    expect(stream.stream.locked).toBe(false);
  });

  it("握手成功后接收可跨过握手截止，离开后重进只从新元数据观察后台", async () => {
    const stream = pendingStream();
    const { button, posts, reads, navigate, client } = await page((path, init) => {
      if (path.includes(OTHER))
        return writerJson(writerChapter({ id: OTHER, title: "另一章", status: "BLOCKED" }));
      return init.method === "POST" ? stream.response : writerJson(streaming);
    });
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(31_000);
    expect(screen.getByRole("button", { name: "停止接收" })).toBeEnabled();
    expect(stream.stream.locked).toBe(true);
    vi.useRealTimers();
    await navigate(OTHER);
    await screen.findByText("另一章");
    expect(stream.stream.locked).toBe(false);
    expect(readCurrentChapterDetail(client, route, false)).toBeUndefined();
    await navigate(CHAPTER);
    expect(screen.queryByRole("button", { name: "生成章节" })).toBeNull();
    await screen.findByText(/正在后台生成/u);
    await waitFor(() => {
      expect(reads().filter((r) => r.path.includes(CHAPTER))).toHaveLength(2);
    });
    expect(posts()).toHaveLength(1);
    expect(reads().every((r) => !new Headers(r.init.headers).has("idempotency-key"))).toBe(true);
  });
});

describe("生成后章节读取", () => {
  it.each(["pending", "503"] as const)("元数据刷新 %s 时仍能停止本页接收，只对账不开新任务", async (mode) => {
    const stream = pendingStream();
    const pending = deferred();
    let first = true;
    const { button, client, posts, reads } = await page((_path, init) => {
      if (init.method === "POST") return stream.response;
      if (!first) return writerJson(streaming);
      first = false;
      return mode === "pending" ? pending.promise : writerFailure("system.dependency_unavailable", 503);
    });
    fireEvent.click(button);
    await screen.findByRole("button", { name: "停止接收" });
    const refresh = client.refetchQueries({ queryKey: metadata, exact: true });
    try {
      await screen.findByText(mode === "pending" ? /正在刷新章节信息/u : "章节读取失败");
      const stop = screen.getByRole("button", { name: "停止接收" });
      expect(stream.stream.locked).toBe(true);
      expect(stop).toBeEnabled();
      expect(stop.closest("[inert]")).toBeNull();
      if (mode === "pending") expect(screen.getByText(/仍可停止接收/u)).toBeVisible();
      expect(screen.queryByRole("button", { name: "生成章节" })).toBeNull();
      fireEvent.click(stop);
      await screen.findByText(/正在后台生成/u);
    } finally {
      pending.resolve(writerJson(writerChapter()));
      await refresh;
    }
    expect(stream.cancelled).toHaveLength(1);
    expect(stream.stream.locked).toBe(false);
    expect(posts()).toHaveLength(1);
    expect(reads()).toHaveLength(2);
    expect(readCurrentChapterDetail(client, route, false)).toEqual(streaming);
  });

  it.each(["chapter", "chapter-with-base-retry", "rule"] as const)(
    "明确拒绝后的 %s GET 响应中断仍可重试，不重发生成",
    async (mode) => {
      let interrupted = false;
      let posts = 0;
      const { requests } = await mountChapterWorkspace((path, init) => {
        if (init.method === "POST") {
          posts++;
          return writerFailure("chapter.streaming_locked", 423);
        }
        const rule = path.includes("/rules?");
        if (posts && !interrupted && rule === (mode === "rule")) {
          interrupted = true;
          return interruptedJson(200);
        }
        return rule ? pageReply([writerRule()]) : writerJson(writerChapter());
      });
      fireEvent.click(await start());
      const retry = () => screen.findByRole("button", { name: "重新读取章节" });
      fireEvent.click(await retry());
      if (mode !== "rule") {
        const baseRetry = await screen.findByRole("button", { name: "重新读取" });
        if (mode === "chapter-with-base-retry") fireEvent.click(baseRetry);
      }
      await waitFor(() => {
        expect(interrupted).toBe(true);
        expect(screen.getByRole("button", { name: "重新读取章节" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "重新读取章节" }).closest("[inert]")).toBeNull();
      });
      if (mode === "chapter") expect(screen.getByText(/章节信息接收中断/u)).toBeVisible();
      expect(screen.queryByText(/无法确认生成结果/u)).toBeNull();
      expect(screen.queryByRole("button", { name: "生成章节" })).toBeNull();
      const count = requests.length;
      fireEvent.click(await retry());
      expect(await start()).toBeEnabled();
      expect(requests.slice(count).map((r) => r.path)).toEqual([
        expect.stringContaining("include_content=false"),
        expect.stringContaining("/rules?")
      ]);
      expect(posts).toBe(1);
    }
  );

  it.each(["chapter", "rule"] as const)("明确拒绝后的 %s GET 挂起不能永久锁住重新读取", async (mode) => {
    const slow = deferred();
    let hold = false;
    const { requests } = await mountChapterWorkspace((path, init) => {
      if (init.method === "POST") return writerFailure("chapter.streaming_locked", 423);
      const rule = path.includes("/rules?");
      if (hold && rule === (mode === "rule")) return slow.promise;
      return rule ? pageReply([writerRule()]) : writerJson(writerChapter());
    });
    fireEvent.click(await start());
    const retry = await screen.findByRole("button", { name: "重新读取章节" });
    vi.useFakeTimers();
    hold = true;
    fireEvent.click(retry);
    try {
      await advance(29_999);
      const read = requests.at(-1);
      expect(read?.init.method).toBe("GET");
      expect(read?.init.signal?.aborted).toBe(false);
      await advance(50);
      expect(read?.init.signal?.aborted).toBe(true);
      hold = false;
      fireEvent.click(screen.getByRole("button", { name: "重新读取章节" }));
      await advance(50);
      expect(screen.getByRole("button", { name: "生成章节" })).toBeEnabled();
      expect(requests.filter((r) => r.init.method === "POST")).toHaveLength(1);
    } finally {
      slow.resolve(writerJson(streaming));
    }
  });

  it.each(["field", "utf8", "json", "bad-field", "bad-utf8"] as const)(
    "生成流 %s 只有未完成的尾帧才先读章节并按原身份重放",
    async (mode) => {
      const stream = pendingStream();
      const prefix = new TextEncoder().encode('data: {"type":"content","payload":{"text":"中');
      const tails = {
        field: prefix.slice(0, 2),
        utf8: prefix.slice(0, -2),
        json: prefix,
        "bad-field": new TextEncoder().encode("da\n\n"),
        "bad-utf8": new Uint8Array([...prefix.slice(0, -2), 10, 10])
      };
      stream.source.enqueue(tails[mode]);
      stream.source.close();
      let sent = 0;
      const { button, posts, reads } = await page((path, init) => {
        if (init.method === "POST") return ++sent === 1 ? stream.response : success(init);
        if (sent === 1) return writerJson(paused);
        return writerJson(path.endsWith("true") ? { ...published, content_markdown: "完整正文" } : published);
      });
      vi.useFakeTimers();
      fireEvent.click(button);
      await advance(200);
      expect(stream.stream.locked).toBe(false);
      if (mode.startsWith("bad-")) {
        expect(screen.getByText(/无法确认生成结果/u)).toBeVisible();
        expect(reads()).toHaveLength(0);
        expect(posts()).toHaveLength(1);
        return;
      }
      expect(reads()[0]?.path).toContain("include_content=false");
      expect(posts()).toHaveLength(2);
      checkIdentity(posts());
      expect(screen.getByText("完整正文")).toBeVisible();
    }
  );

  it.each([200, 502, 404])("生成成功，元数据 %i 响应体中断时按读取阶段保留或撤销资格", async (status) => {
    let first = true;
    const { button, posts, reads, client } = await page((path, init) => {
      if (init.method === "POST") return success(init);
      if (first) {
        first = false;
        return interruptedJson(status);
      }
      return writerJson(path.endsWith("true") ? { ...published, content_markdown: "完整重读" } : published);
    });
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(999);
    expect(reads()).toHaveLength(1);
    expect(readCurrentChapterDetail(client, route, false)).toBeUndefined();
    expect(screen.queryByRole("button", { name: "生成章节" })).toBeNull();
    await advance(200);
    if (status === 404) {
      expect(reads()).toHaveLength(1);
      expect(screen.queryByRole("region", { name: "章节生成" })).toBeNull();
    } else {
      expect(screen.getByText("完整重读")).toBeVisible();
      expect(reads()).toHaveLength(3);
    }
    expect(posts()).toHaveLength(1);
  });

  it("同键抢锁只消耗一轮，重放与所有结算读取沿用原 trace，普通读取换号", async () => {
    let sent = 0;
    const { button, posts, reads, client } = await page((path, init) => {
      if (init.method === "POST") {
        if (++sent === 1) return writerStream();
        if (sent === 2) return writerFailure("chapter.streaming_locked", 423);
        return success(init);
      }
      return writerJson(
        sent < 3
          ? paused
          : { ...writerReviewed(), ...(path.endsWith("true") ? { content_markdown: "同键找回" } : {}) }
      );
    });
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(999);
    expect(posts()).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /重新读取章节|重新生成/u })).toBeNull();
    await advance(200);
    expect(screen.getByText("同键找回")).toBeVisible();
    expect(posts()).toHaveLength(3);
    checkIdentity(posts());
    expect(reads().map((r) => r.path.split("=")[1])).toEqual(["false", "false", "false", "true"]);
    const trace = new Headers(posts()[0]?.init.headers).get("x-trace-id");
    for (const { init } of reads()) {
      const headers = new Headers(init.headers);
      expect(headers.get("x-trace-id")).toBe(trace);
      expect(headers.has("idempotency-key")).toBe(false);
    }
    await act(async () => {
      await client.refetchQueries({ queryKey: qk.chapterRoot(CHAPTER) });
    });
    const independent = reads()
      .slice(4)
      .map((r) => new Headers(r.init.headers).get("x-trace-id"));
    expect(independent).toHaveLength(2);
    expect(new Set([trace, ...independent]).size).toBe(3);
  });

  it("断流后元数据先 503 再挂起，继续必须从新的 GET 恢复原任务", async () => {
    const held = deferred();
    let count = 0;
    let sent = 0;
    const { button, posts, reads, client } = await page((path, init) => {
      if (init.method === "POST") return ++sent === 1 ? writerStream() : success(init);
      if (++count === 1) return writerFailure("system.dependency_unavailable", 503);
      if (count === 2) return held.promise;
      if (count === 3) return writerJson(streaming);
      if (count === 4) return writerJson(paused);
      return writerJson(path.endsWith("true") ? { ...published, content_markdown: "中断后核对" } : published);
    });
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(300_050);
    held.resolve(writerJson(writerChapter()));
    await advance(50);
    expect(readCurrentChapterDetail(client, route, false)).toBeUndefined();
    expect(reads()).toHaveLength(2);
    expect(resume()).toBeEnabled();
    fireEvent.click(resume());
    await advance(500);
    expect(reads()).toHaveLength(3);
    expect(posts()).toHaveLength(1);
    await advance(700);
    expect(posts()).toHaveLength(2);
    checkIdentity(posts());
    expect(screen.getByText("中断后核对")).toBeVisible();
  });

  it("成功后元数据持续 503 耗尽窗口，允许直接继续读取同一终态", async () => {
    let ready = false;
    const { button, posts, reads, client } = await page((path, init) => {
      if (init.method === "POST") return success(init);
      if (!ready) return writerFailure("system.dependency_unavailable", 503);
      return writerJson(path.endsWith("true") ? { ...published, content_markdown: "已恢复读取" } : published);
    });
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(300_050);
    expect(reads()).toHaveLength(23);
    expect(readCurrentChapterDetail(client, route, false)).toBeUndefined();
    expect(resume()).toBeEnabled();
    expect(resume().closest("[inert]")).toBeNull();
    ready = true;
    fireEvent.click(resume());
    await advance(300);
    expect(posts()).toHaveLength(1);
    expect(reads()).toHaveLength(25);
    expect(screen.getByText("已恢复读取")).toBeVisible();
  });

  it("成功后的元数据超时只保留只读对账，继续后取回正文", async () => {
    const gate = deferred();
    let ready = false;
    const { button, posts, reads, client } = await page((path, init) => {
      if (init.method === "POST") return success(init);
      if (!ready) return gate.promise;
      return writerJson(
        path.endsWith("true") ? { ...writerReviewed(), content_markdown: "找回正式版本" } : writerReviewed()
      );
    });
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(10);
    expect(reads()).toHaveLength(1);
    await advance(300_000);
    ready = true;
    gate.resolve(writerJson(writerChapter()));
    await advance(20);
    expect(reads()[0]?.init.signal?.aborted).toBe(true);
    expect(readCurrentChapterDetail(client, route, false)).toBeUndefined();
    expect(screen.queryByRole("button", { name: /生成章节|重新生成/u })).toBeNull();
    expect(screen.queryByText(/system\.unknown/u)).toBeNull();
    const retry = resume();
    expect(retry).toBeEnabled();
    expect(retry.closest("[inert]")).toBeNull();
    fireEvent.click(retry);
    await advance(250);
    expect(screen.getByText("找回正式版本")).toBeVisible();
    expect(posts()).toHaveLength(1);
    expect(reads().map((r) => r.path.split("=")[1])).toEqual(["false", "false", "true"]);
    expect(readCurrentChapterDetail(client, route, false)).toEqual(writerReviewed());
  });

  it.each(["invalidate", "not-found"] as const)("连续两轮结算超时后 %s 立即撤销保留资格", async (ending) => {
    const first = deferred();
    const second = deferred();
    let count = 0;
    const { client, button, posts, reads } = await page((_, init) => {
      if (init.method === "POST") return success(init);
      if (++count === 1) return first.promise;
      if (count === 2) return second.promise;
      return writerFailure("chapter.not_found", 404);
    });
    vi.useFakeTimers();
    try {
      fireEvent.click(button);
      await advance(300_050);
      fireEvent.click(resume());
      await advance(300_050);
      expect(resume()).toBeEnabled();
      expect(reads().map((r) => r.init.signal?.aborted)).toEqual([true, true]);
    } finally {
      first.resolve(writerJson(writerChapter()));
      second.resolve(writerJson(writerChapter()));
    }
    await advance(10);
    if (ending === "invalidate")
      await act(async () => {
        await client.invalidateQueries({ queryKey: metadata, refetchType: "none" });
      });
    else fireEvent.click(resume());
    await advance(150);
    expect(screen.queryByRole("button", { name: /继续对账|生成章节|重新生成/u })).toBeNull();
    expect(readCurrentChapterDetail(client, route, false)).toBeUndefined();
    expect(posts()).toHaveLength(1);
    expect(reads()).toHaveLength(ending === "invalidate" ? 2 : 3);
    if (ending === "not-found") expect(screen.getByText("找不到该章节")).toBeVisible();
  });

  it("审核后另一页发布，正文先看到新 Git 提交时一次重读核对两种详情", async () => {
    let current = writerReviewing();
    const { button, posts, reads, client } = await page((path, init) => {
      if (init.method === "POST") return success(init);
      if (!path.endsWith("true")) return writerJson(current);
      return writerJson({
        ...current,
        content_markdown: current.revision === 7 ? "作者新版本" : "原生成版本"
      });
    });
    fireEvent.click(button);
    await screen.findByText("原生成版本");
    current = writerReviewed();
    await act(async () => {
      await client.refetchQueries({ queryKey: metadata });
    });
    await screen.findByText("准备审核决定");
    expect(client.getQueryState(body)?.isInvalidated).toBe(false);
    expect(readCurrentChapterDetail(client, route, true, "command")?.revision).toBe(6);
    current = published;
    await act(async () => {
      await client.refetchQueries({ queryKey: body });
    });
    const retry = await screen.findByRole("button", { name: "重新读取正文与报告" });
    expect(screen.queryByText("准备审核决定")).toBeNull();
    expect(screen.queryByText(/作者新版本|原生成版本/u)).toBeNull();
    const before = reads().length;
    fireEvent.click(retry);
    expect(await screen.findByText("作者新版本")).toBeVisible();
    expect(
      reads()
        .slice(before)
        .map((r) => r.path.split("=")[1])
        .sort()
    ).toEqual(["false", "true"]);
    expect(readCurrentChapterDetail(client, route, false)).toEqual(published);
    expect(posts()).toHaveLength(1);
  });

  it("正文已观察到更高版本时，元数据里的 REVISING 不能授权又一次生成", async () => {
    const revising = writerReviewed({ status: "REVISING", revision: 7 });
    let current = revising;
    const { button, posts, client } = await page((path, init) => {
      if (init.method === "POST") return success(init);
      return writerJson(path.endsWith("true") ? { ...current, content_markdown: "校验正文" } : current);
    });
    fireEvent.click(button);
    const regenerate = await screen.findByRole("button", { name: "按当前 Rule 重新生成" });
    await screen.findByText("校验正文");
    current = { ...published, revision: 8 };
    await act(async () => {
      await client.refetchQueries({ queryKey: body });
      fireEvent.click(regenerate);
    });
    expect(posts()).toHaveLength(1);
    const retry = await screen.findByRole("button", { name: "重新读取正文" });
    expect(screen.queryByRole("button", { name: "按当前 Rule 重新生成" })).toBeNull();
    fireEvent.click(retry);
    await screen.findByText("校验正文");
    expect(readCurrentChapterDetail(client, route, false)).toEqual(current);
    expect(posts()).toHaveLength(1);
  });

  it("生成 revision 5 后直接读到作者已发布的 revision 7，不以旧报告拒绝当前正文", async () => {
    const { button, posts } = await page((path, init) => {
      if (init.method === "POST") return success(init);
      return writerJson(
        path.endsWith("true") ? { ...published, content_markdown: "作者发布的新正文" } : published
      );
    });
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(250);
    expect(screen.getByText("作者发布的新正文")).toBeVisible();
    expect(screen.queryByText(/依据不一致/u)).toBeNull();
    expect(posts()).toHaveLength(1);
  });
});
