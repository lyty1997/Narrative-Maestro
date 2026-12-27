// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证工作台自动审核面板的只读呈现、状态交接、刷新与错误边界。
 */

import { readFileSync } from "node:fs";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChapterResource } from "@narrative-maestro/shared";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { readCurrentChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { mountChapterWorkspace, setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import {
  CHAPTER,
  OTHER,
  PROJECT,
  TASK,
  writerChapter,
  writerOperation,
  writerReviewed,
  writerReviewing,
  writerRule
} from "../helpers/writer-fixture.ts";
import {
  planReply,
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

const queued = writerReviewing();
const active = { request_id: OTHER, source: "author_publish", status: "running", task_id: TASK } as const;
const panel = () => screen.getByRole("region", { name: "自动审核" });
const forbidden =
  /开始审核|取消审核|重新生成|修改正文|重新审核|确认通过|修改章节|阻塞并修复|预计|百分比|%|trace|private|chapter\.review/u;
const path = `/api/v1/chapters/${CHAPTER}?include_content=false`;
type Requests = Awaited<ReturnType<typeof mountChapterWorkspace>>["requests"];
function assertReads(requests: Requests, n: number): void {
  expect(requests).toHaveLength(n);
  for (const r of requests) {
    expect([r.init.method, r.path]).toEqual(["GET", path]);
    expect(new Headers(r.init.headers).has("Idempotency-Key")).toBe(false);
    expect(r.init.body).toBeUndefined();
  }
}
async function advance(ms = 10) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
function setHidden(hidden: boolean): void {
  vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

async function mountSavedChapter(read: (content: boolean) => Response | Promise<Response>) {
  let generated = false;
  const workspace = await mountChapterWorkspace((path, init) => {
    if (path.endsWith("/plan")) return planReply(writerRule());
    if (init.method === "POST") {
      const op = writerOperation();
      const traceId = new Headers(init.headers).get("x-trace-id");
      if (!traceId) throw new Error("请求缺少 traceId");
      generated = true;
      return writerStream(...writerSuccess({ ...op, identity: { ...op.identity, traceId } }));
    }
    return generated ? read(path.endsWith("=true")) : writerJson(writerChapter());
  });
  fireEvent.click(await screen.findByRole("button", { name: "生成章节" }));
  await screen.findByText("渡口有一盏灯。");
  await screen.findByText("本页会自动更新审核状态。");
  return workspace;
}

describe("#250 真实路由只显示本章自动审核阶段", () => {
  describe.each([
    ["writer_generated", "章节生成"],
    ["author_publish", "保存正式版"],
    ["chapter_revert", "恢复旧版"]
  ] as const)("%s", (source, label) => {
    it.each([
      ["queued", "等待自动审核"],
      ["running", "自动审核中"],
      ["retrying", "正在重试"],
      ["failed", "自动审核失败"]
    ] as const)("%s 的来源、短编号与动作", async (status, title) => {
      const identity = { source, request_id: OTHER };
      const auto_review =
        status === "queued"
          ? { ...identity, status }
          : status === "failed"
            ? {
                ...identity,
                status,
                task_id: TASK,
                error_code: "llm.gateway_circuit_tripped" as const,
                params: { trace_id: "private trace", cause: "private cause", __debug: "private-field" }
              }
            : { ...identity, status, task_id: TASK };
      const current = writerReviewing({ auto_review });
      const { requests } = await mountChapterWorkspace(() => writerJson(current));
      await screen.findByRole("heading", { name: title });
      if (status !== "failed") await screen.findByText("本页会自动更新审核状态。");
      const region = within(panel());
      expect(region.getByText(label + "后发起的审核")).toBeVisible();
      expect(region.getByText("请求编号")).not.toBeVisible();
      fireEvent.click(region.getByText("查看审核编号"));
      expect(region.getByText("请求编号")).toBeVisible();
      expect(region.getByText("018f0000…0105")).toBeVisible();
      expect(region.queryByText("任务编号") !== null).toBe(status !== "queued");
      expect(region.queryByText("018f0000…0106") !== null).toBe(status !== "queued");
      expect(region.queryByRole("button")).toBeNull();
      expect(panel()).not.toHaveTextContent(forbidden);
      expect(panel().outerHTML).not.toContain(OTHER);
      expect(panel().outerHTML).not.toContain(TASK);
      if (status === "failed") {
        expect(region.getByRole("alert")).toHaveTextContent("生成服务暂时不可用，请稍后再试。");
        expect(document.body.innerHTML).not.toMatch(/private|gateway_circuit_tripped|trace_id/u);
      } else expect(region.getByRole("status")).toHaveTextContent(title);
      assertReads(requests, status === "failed" ? 1 : 2);
    });
  });
  it("StrictMode 冷挂载释放基座首次 GET，剩余一次有效详情和一次观察", async () => {
    const { requests } = await mountChapterWorkspace(() => writerJson(queued), true);
    await screen.findByText("本页会自动更新审核状态。");
    assertReads(requests, 3);
    expect(requests.map((r) => r.init.signal?.aborted)).toEqual([true, false, false]);
  });

  it("失败模板不可渲染服务端附带的原始参数", async () => {
    const blocked = writerReviewing({
      auto_review: {
        ...active,
        status: "failed",
        error_code: "request.body_too_large",
        params: { max_bytes: "private parameter" }
      }
    });
    const { requests } = await mountChapterWorkspace(() => writerJson(blocked));
    await screen.findByText("自动审核失败");
    expect(panel()).toHaveTextContent("提交内容过大");
    expect(document.body.innerHTML).not.toContain("private parameter");
    expect(panel()).not.toHaveTextContent(forbidden);
    assertReads(requests, 1);
  });
  it("历史标记只提示缺失依据，没有任务编号和定时请求", async () => {
    const historical = writerReviewing({ auto_review: { status: "legacy_unresolved" } });
    const { requests } = await mountChapterWorkspace(() => writerJson(historical));
    await screen.findByText("这份旧审核缺少版本记录，暂时无法确认审核进度。");
    expect(panel()).not.toHaveTextContent(/请求编号|任务编号|来源/u);
    expect(within(panel()).queryByRole("button")).toBeNull();
    assertReads(requests, 1);
  });
  it.each(["首次", "轮询"] as const)("%s 返回损坏的审核数据时关闭全部槽位和操作", async (when) => {
    let first = when === "轮询";
    const { requests } = await mountChapterWorkspace(() => {
      if (first) {
        first = false;
        return writerJson(queued);
      }
      return writerJson({ ...queued, auto_review: { ...active, status: "private-unknown" } });
    });
    await screen.findByText("未能打开章节");
    expect(screen.getByRole("alert")).toHaveTextContent("暂时无法显示这一章");
    expect(screen.queryByRole("button")).toBeNull();
    expect(document.body.textContent).not.toMatch(/private|等待自动审核|自动审核中|审核失败/u);
    assertReads(requests, when === "首次" ? 1 : 2);
  });
  it("面板没有传输、查询、计时、键、DTO 或报告解释权限", () => {
    const file = readFileSync("apps/web/src/features/auto-review/auto-review-panel.tsx", "utf8");
    expect(file).not.toMatch(
      /fetch\s*\(|set(?:Timeout|Interval)|AbortController|idempotenc|\.auto_review|latest_review|chapter\.status|[Qq]ueryClient|[Dd]ecision|[Rr]eport|\/review\b/u
    );
    expect([...file.matchAll(/from\s+"([^"]+)"/gu)].map((m) => m[1])).toEqual(
      expect.arrayContaining(["./use-auto-review.ts", "../../api/errors.ts"])
    );
    for (const [, path] of file.matchAll(/from\s+"([^"]+)"/gu)) {
      expect([
        "react",
        "../../api/errors.ts",
        "../chapters/chapter-detail.tsx",
        "./use-auto-review.ts",
        "./auto-review-panel.module.css"
      ]).toContain(path);
    }
  });
});

describe("#250 自动刷新与交接", () => {
  it("加载、网络错误、恢复和隐藏时显示实际状态，卸载后不再读取", async () => {
    let reply!: (res: Response) => void;
    const slow = new Promise<Response>((done) => {
      reply = done;
    });
    let n = 0;
    const { rendered, requests } = await mountChapterWorkspace(() => (++n === 2 ? slow : writerJson(queued)));
    await screen.findByText("正在查看审核进度…");
    expect(within(panel()).queryByRole("button")).toBeNull();
    vi.useFakeTimers();
    reply(writerFailure("system.dependency_unavailable", 503));
    await advance();
    expect(panel()).toHaveTextContent("暂时无法更新审核状态，本页会继续尝试。");
    expect(panel()).not.toHaveTextContent(forbidden);
    await advance(1000);
    expect(panel()).toHaveTextContent("本页会自动更新审核状态。");
    setHidden(true);
    expect(panel()).toHaveTextContent("页面已隐藏，自动刷新已暂停。");
    await advance(30_000);
    assertReads(requests, 3);
    setHidden(false);
    await advance();
    expect(panel()).toHaveTextContent("本页会自动更新审核状态。");
    rendered.unmount();
    await advance(360_000);
    assertReads(requests, 4);
  });
  it("截止后可键盘单读，快速重复合并，刷新同一请求后焦点可继续并且不重开窗口", async () => {
    vi.useFakeTimers();
    let current = queued;
    const { requests } = await mountChapterWorkspace(() => writerJson(current));
    await advance();
    await advance();
    await advance(300_000);
    expect(panel()).toHaveTextContent("本页已暂停自动刷新。");
    assertReads(requests, 24);
    const refresh = screen.getByRole("button", { name: "刷新状态" });
    refresh.focus();
    expect(refresh).toHaveFocus();
    current = writerReviewing({ auto_review: active });
    fireEvent.click(refresh);
    fireEvent.click(refresh);
    await advance();
    await advance();
    expect(panel()).toHaveTextContent("自动审核中");
    expect(screen.getByRole("button", { name: "刷新状态" })).toHaveFocus();
    await advance(60_000);
    assertReads(requests, 25);
  });
  it.each(["manual", "visible"] as const)("截止后的 %s 单读挂起会释放并可重试，不重启轮询", async (mode) => {
    vi.useFakeTimers();
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>((done) => {
      resolve = done;
    });
    let hold = false;
    const { requests, client } = await mountChapterWorkspace(() => (hold ? pending : writerJson(queued)));
    await advance();
    await advance();
    if (mode === "visible") setHidden(true);
    await advance(300_000);
    const before = requests.length;
    hold = true;
    const refresh = () => screen.getByRole("button", { name: "刷新状态" });
    if (mode === "visible") setHidden(false);
    else fireEvent.click(refresh());
    try {
      await advance();
      expect(panel()).toHaveTextContent("正在查看审核进度");
      const signal = requests.at(-1)?.init.signal;
      expect(signal?.aborted).toBe(false);
      await advance(30_000);
      expect(signal?.aborted).toBe(true);
      expect(client.getQueryState(qk.chapter(CHAPTER, false))?.fetchStatus).toBe("idle");
      expect(panel()).toHaveTextContent("刷新失败，当前显示的是上次的审核进度");
      expect(refresh().closest("[inert]")).toBeNull();
      hold = false;
      fireEvent.click(refresh());
      await advance();
    } finally {
      resolve(writerJson(writerReviewed()));
    }
    await advance(600_000);
    expect(panel()).toHaveTextContent("本页已暂停自动刷新");
    expect(refresh()).toBeEnabled();
    assertReads(requests, before + 2);
  });

  it("暂停后单读失败保留提示，基座重读见到最终失败后只留安全摘要", async () => {
    vi.useFakeTimers();
    const failed = writerReviewing({
      auto_review: {
        ...active,
        status: "failed",
        error_code: "llm.gateway_circuit_tripped",
        params: { trace_id: "private" }
      }
    });
    let response = () => writerJson(queued);
    const { requests } = await mountChapterWorkspace(() => response());
    await advance();
    await advance();
    await advance(300_000);
    response = () => writerFailure("system.dependency_unavailable", 503);
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await advance();
    await advance(60_000);
    expect(panel()).toHaveTextContent("刷新失败，当前显示的是上次的审核进度。");
    expect(screen.queryByRole("button", { name: "刷新状态" })).toBeNull();
    assertReads(requests, 25);
    response = () => writerJson(failed);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await advance();
    await advance(360_000);
    expect(panel()).toHaveTextContent("自动审核失败");
    expect(screen.getByRole("alert")).toHaveTextContent("生成服务暂时不可用");
    expect(within(panel()).queryByRole("button")).toBeNull();
    expect(screen.getAllByRole("button")).toEqual([
      screen.getByRole("button", { name: "编辑章节正文" }),
      screen.getByRole("button", { name: "查看版本历史" })
    ]);
    expect(document.body.textContent).not.toMatch(/刷新失败，当前显示的是上次的审核进度|追踪编号|private/u);
    expect(panel()).not.toHaveTextContent(forbidden);
    assertReads(requests, 26);
  });
  it("手工读取未完成时移开焦点，同一请求成功也不夺回焦点", async () => {
    vi.useFakeTimers();
    let release!: (value: Response) => void;
    const pending = new Promise<Response>((done) => {
      release = done;
    });
    let pause = false;
    const { requests } = await mountChapterWorkspace(() => (pause ? pending : writerJson(queued)));
    await advance();
    await advance();
    await advance(300_000);
    const refresh = screen.getByRole("button", { name: "刷新状态" });
    pause = true;
    refresh.focus();
    fireEvent.click(refresh);
    await advance();
    expect(screen.queryByRole("button", { name: "刷新状态" })).toBeNull();
    const back = screen.getByRole("link", { name: "返回章节列表" });
    back.focus();
    expect(back).toHaveFocus();
    release(writerJson(queued));
    await advance();
    await advance();
    expect(screen.getByRole("button", { name: "刷新状态" })).toBeVisible();
    expect(back).toHaveFocus();
    assertReads(requests, 25);
  });
  it.each(["USER_REVIEW", "APPROVED", "REVISING", "BLOCKED"] as const)(
    "直达 %s 时只留当前资源，旧面板不再出现",
    async (status) => {
      let current: ChapterResource = queued;
      const { client, requests } = await mountChapterWorkspace((path) =>
        path.endsWith("/plan")
          ? planReply(writerRule())
          : writerJson(path.endsWith("=true") ? { ...current, content_markdown: "权威送审正文" } : current)
      );
      await screen.findByText("本页会自动更新审核状态。");
      setHidden(true);
      current = writerReviewed({ status, revision: status === "USER_REVIEW" ? 6 : 8 });
      setHidden(false);
      const route = { chapterId: CHAPTER, projectId: PROJECT };
      await waitFor(() => {
        expect(screen.queryByText("等待自动审核")).toBeNull();
      });
      expect(readCurrentChapterDetail(client, route, false)).toEqual(current);
      expect(panel().textContent).not.toMatch(/确认通过|修改章节|阻塞并修复|审核结论|刷新状态/u);
      expect(panel().textContent).not.toContain(current.latest_review?.id);
      if (status === "USER_REVIEW") {
        await screen.findByText("权威送审正文");
        expect(screen.getByText("旧报告没有记录当时审核的版本。")).toBeVisible();
        expect(screen.getByText(current.latest_review?.id ?? "缺少报告")).not.toBeVisible();
        fireEvent.click(screen.getByText("查看审核版本和编号"));
        expect(screen.getByText(current.latest_review?.id ?? "缺少报告")).toBeVisible();
        expect(screen.getByRole("button", { name: "准备审核决定" })).toBeEnabled();
      } else expect(document.body.textContent).not.toMatch(/审核结论|准备审核决定/u);
      expect(document.body.textContent).not.toMatch(/确认通过|修改章节|阻塞并修复/u);
      assertReads(
        requests.filter((r) => !r.path.endsWith("/plan") && !r.path.endsWith("=true")),
        3
      );
      // 审核轮询仍然只读元数据。交接后，审核区或只读正文区恰有一个读取者。
      const manuscript = await screen.findByRole("region", { name: "当前已保存正文" });
      expect(manuscript.textContent).toBe("权威送审正文");
      expect(panel().contains(manuscript)).toBe(false);
      expect(requests.filter((r) => r.path.endsWith("=true")).map((r) => r.path)).toEqual([
        path.replace("false", "true")
      ]);
      expect(requests.every((r) => r.init.method === "GET")).toBe(true);
    }
  );
  it.each(["focus", "reconnect", "in-flight"] as const)(
    "隐藏超过缓存期，%s 交接仅刷新一次正文，旧结果只能查看",
    async (mode) => {
      let current = queued;
      let resolve!: (response: Response) => void;
      const pending = new Promise<Response>((done) => {
        resolve = done;
      });
      let handoff = false;
      let accept!: (r: Response) => void;
      const fresh = new Promise<Response>((done) => {
        accept = done;
      });
      const { requests, client } = await mountSavedChapter((content) => {
        if (!content) return writerJson(current);
        if (handoff) return fresh;
        return current === queued ? writerJson({ ...current, content_markdown: "渡口有一盏灯。" }) : pending;
      });
      let refetch: Promise<void> | undefined;
      vi.useFakeTimers();
      try {
        setHidden(true);
        focusManager.setFocused(false);
        if (mode === "reconnect") onlineManager.setOnline(false);
        await advance(16_000);
        current = writerReviewed();
        // 显式重读也可能恰在交接前开始。旧 GET 应回滚，不能把同一提交的已读正文变成协议错误。
        if (mode === "in-flight") {
          refetch = client.refetchQueries({ queryKey: qk.chapter(CHAPTER, true), exact: true });
          await advance();
          expect(requests.at(-1)?.path).toContain("include_content=true");
        }
        const before = requests.length;
        handoff = true;
        if (mode === "reconnect") onlineManager.setOnline(true);
        setHidden(false);
        if (mode === "focus") focusManager.setFocused(true);
        await advance();
        resolve(writerJson({ ...current, content_markdown: "迟到的响应" }));
        await advance();
        expect(screen.getByText("待作者审核")).toBeVisible();
        expect(screen.getByText("渡口有一盏灯。")).toBeVisible();
        expect(screen.queryByText(/迟到的响应|发生未预期错误/u)).toBeNull();
        if (mode === "in-flight") expect(requests[before - 1]?.init.signal?.aborted).toBe(true);
        assertReads(requests.slice(before, before + 1), 1);
        expect(requests.slice(before + 1).map((r) => [r.init.method, r.path])).toEqual([
          ["GET", path.replace("false", "true")]
        ]);
        expect(
          readCurrentChapterDetail(client, { chapterId: CHAPTER, projectId: PROJECT }, true)
        ).toBeUndefined();
        expect(screen.queryByText("准备审核决定")).toBeNull();
        accept(writerJson({ ...current, content_markdown: "渡口有一盏灯。" }));
        await advance();
        expect(screen.getByText("准备审核决定")).toBeVisible();
        expect(
          readCurrentChapterDetail(client, { chapterId: CHAPTER, projectId: PROJECT }, true, "command")
            ?.revision
        ).toBe(6);
        expect(requests).toHaveLength(before + 2);
      } finally {
        accept(writerJson(current));
        resolve(writerJson(queued));
        await refetch;
        focusManager.setFocused(undefined);
        onlineManager.setOnline(true);
      }
    }
  );

  it.each([true, false])("Writer 保存后交接只显示匹配当前 Git 的已保存正文，同一版本 %s", async (sameRef) => {
    let current = queued;
    let denied = false;
    const { requests, client } = await mountSavedChapter((content) => {
      if (!content) return writerJson(current);
      if (denied) return writerFailure("chapter.not_found", 404);
      return writerJson({
        ...current,
        content_markdown: current.git_ref === queued.git_ref ? "渡口有一盏灯。" : "江上有一叶舟。"
      });
    });
    setHidden(true);
    current = sameRef
      ? writerReviewed()
      : writerChapter({ status: "APPROVED", revision: 9, git_ref: "b".repeat(40) });
    setHidden(false);
    await screen.findByText(sameRef ? "待作者审核" : "已通过");
    expect(screen.queryByText("等待自动审核")).toBeNull();
    expect(screen.queryByText("渡口有一盏灯。") !== null).toBe(sameRef);
    expect(screen.queryByText("刷新正文") !== null).toBe(!sameRef);
    if (sameRef) await screen.findByText("准备审核决定");
    expect(client.getQueryState(qk.chapter(CHAPTER, true))?.isInvalidated).toBe(!sameRef);
    expect(
      readCurrentChapterDetail(client, { chapterId: CHAPTER, projectId: PROJECT }, true, "command")?.revision
    ).toBe(sameRef ? 6 : undefined);
    expect(requests.filter((r) => r.init.method === "POST").map((r) => r.path)).toEqual([
      `/api/v1/chapters/${CHAPTER}/generate`
    ]);
    expect(requests.filter((r) => r.path.endsWith("=true"))).toHaveLength(sameRef ? 2 : 1);
    if (sameRef) {
      denied = true;
      await act(async () => {
        await client.refetchQueries({ queryKey: qk.chapter(CHAPTER, true), exact: true });
      });
      await waitFor(() => {
        expect(screen.queryByText("渡口有一盏灯。")).toBeNull();
      });
      expect(screen.queryByRole("region", { name: "当前已保存正文" })).toBeNull();
    } else {
      expect(screen.getByRole("alert")).toHaveTextContent("章节版本已变化，请刷新正文。");
      fireEvent.click(screen.getByRole("button", { name: "刷新正文" }));
      await screen.findByText("江上有一叶舟。");
      expect(screen.queryByText("渡口有一盏灯。")).toBeNull();
    }
    expect(requests.filter((r) => r.path.endsWith("=true"))).toHaveLength(sameRef ? 3 : 2);
  });
  it.each([
    ["auth.session_expired", 401, "登录状态已失效"],
    ["chapter.not_found", 404, "找不到该章节"]
  ] as const)("%s 时撤下任务、短编号和刷新入口", async (code, status, message) => {
    let first = true;
    const { requests } = await mountChapterWorkspace(() => {
      if (first) {
        first = false;
        return writerJson(queued);
      }
      return writerFailure(code, status);
    });
    await screen.findByText(message);
    expect(document.body.textContent).not.toMatch(/等待自动审核|刷新状态|请求编号|018f0000/u);
    expect(screen.queryByRole("button")).toBeNull();
    assertReads(requests, 2);
  });
});
