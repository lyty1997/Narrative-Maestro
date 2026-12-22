// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证章节 Index 的真实 query/controller 装配、项目隔离与确认后导航。
 */

import type { ChapterResource, ErrorCode, ProjectResource } from "@narrative-maestro/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  createSessionQueryClientOwner,
  isRetiredSessionQueryClient
} from "../../apps/web/src/api/session-query-client.ts";
import { ChapterIndex } from "../../apps/web/src/features/chapters/chapter-index.tsx";
import { acquireChapterCreateOwner } from "../../apps/web/src/features/chapters/create-controller.ts";
import { readFreshRuleChapter } from "../../apps/web/src/features/rules/use-rule-list.ts";
import { WorkspaceProjectProvider } from "../../apps/web/src/features/workspace/project-context.tsx";
import { chapterDetailPath } from "../../apps/web/src/features/workspace/routes.ts";

const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("../../apps/web/src/api/navigation.ts", () => ({ useAppRouter: () => ({ push }) }));
const session = vi.hoisted(() => ({ user: { timezone: "Asia/Shanghai" } }));
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({
  useAuthSession: () => ({ state: { kind: "authenticated", session } })
}));

const PROJECT = "018f0000-0000-7000-8000-000000000b01";
const OTHER = "018f0000-0000-7000-8000-000000000b02";
const VOLUME = "018f0000-0000-7000-8000-000000000b03";
const CREATED = "018f0000-0000-7000-8000-000000000b04";
const REQUEST = "018f0000-0000-7000-8000-000000000b05";
const TRACE = "018f0000-0000-7000-8000-000000000b06";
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
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z"
  };
}

function chapter(
  number: number,
  id = `018f0000-0000-7000-8000-${String(number).padStart(12, "0")}`
): ChapterResource {
  return {
    id,
    project_id: PROJECT,
    volume_id: VOLUME,
    chapter_number: number,
    title: `章节 ${number}`,
    status: "BACKLOG",
    draft_substate: null,
    git_ref: null,
    revision: 1,
    draft_revision: 1,
    draft_updated_at: null,
    has_unpublished_draft: false,
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z"
  };
}

function success(data: unknown, page?: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({
      data,
      ...(page === undefined ? {} : { page }),
      meta: { request_id: REQUEST, trace_id: TRACE }
    }),
    { status, headers: { "content-type": "application/json" } }
  );
}

function failure(code: ErrorCode, status: number): Response {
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

function backend(initial: ChapterResource[] = []) {
  let rows = initial;
  let mode: "normal" | "unknown" | ErrorCode = "normal";
  const operations = new Map<string, ChapterResource>();
  const writes: { key: string | null; trace: string | null; body: string | undefined }[] = [];
  const reads: string[] = [];
  const fetchMock = vi.fn((input: string, init?: RequestInit): Promise<Response> => {
    if (input === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-test" }));
    const url = new URL(input, "http://test");
    const method = init?.method ?? "GET";
    if (url.pathname.endsWith("/rules"))
      return Promise.resolve(success([], { cursor: null, next_cursor: null, limit: 20, has_more: false }));
    if (method === "GET" && url.pathname.endsWith("/chapters")) {
      reads.push(input);
      const cursor = url.searchParams.get("cursor");
      const offset = cursor === null ? 0 : 50;
      const selected = rows.slice(offset, offset + 50);
      const next = offset + 50 < rows.length ? "opaque-cursor" : null;
      return Promise.resolve(
        success(selected, { cursor, next_cursor: next, limit: 50, has_more: next !== null })
      );
    }
    if (method === "POST" && url.pathname.endsWith("/chapters")) {
      const headers = new Headers(init?.headers);
      const key = headers.get("Idempotency-Key");
      writes.push({
        key,
        trace: headers.get("X-Trace-Id"),
        body: typeof init?.body === "string" ? init.body : undefined
      });
      const existing = key === null ? undefined : operations.get(key);
      if (existing !== undefined) return Promise.resolve(success(existing, undefined, 201));
      if (mode !== "normal" && mode !== "unknown") {
        const code = mode;
        mode = "normal";
        return Promise.resolve(failure(code, code === "chapter.number_conflict" ? 409 : 404));
      }
      if (typeof init?.body !== "string") throw new Error("创建请求缺少 JSON body");
      const body = JSON.parse(init.body) as { chapter_number: number; title: string };
      const created = { ...chapter(body.chapter_number, CREATED), title: body.title };
      rows = [...rows, created].toSorted((a, b) => a.chapter_number - b.chapter_number);
      if (key !== null) operations.set(key, created);
      if (mode === "unknown") {
        mode = "normal";
        return Promise.reject(new TypeError("response lost"));
      }
      return Promise.resolve(success(created, undefined, 201));
    }
    return Promise.reject(new Error(`unexpected request ${method} ${url.pathname}`));
  });
  return {
    fetchMock,
    reads,
    writes,
    setMode: (next: typeof mode) => {
      mode = next;
    }
  };
}

function mount(id = PROJECT, client = createAppQueryClient("browser")) {
  clients.add(client);
  const element = (projectId: string) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(WorkspaceProjectProvider, {
        project: project(projectId),
        children: createElement(ChapterIndex)
      })
    );
  const view = render(element(id));
  return { client, view, element };
}

function fillForm(number = "2", title = "新章节") {
  const form = within(screen.getByRole("form", { name: "创建章节" }));
  fireEvent.change(form.getByLabelText("章节号"), { target: { value: number } });
  fireEvent.change(form.getByLabelText("章节标题"), { target: { value: title } });
  return form;
}

beforeEach(() => {
  session.user.timezone = "Asia/Shanghai";
  push.mockReset();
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

describe("Chapter Index", () => {
  it.each([
    ["Asia/Shanghai", "2026-08-02"],
    ["America/Los_Angeles", "2026-08-01"],
    ["invalid/timezone", "2026-08-02"]
  ])("章节卡片按登录时区 %s 显示草稿日期，保留原始时间戳", async (zone, date) => {
    session.user.timezone = zone;
    const instant = "2026-08-01T17:00:01.000Z";
    vi.stubGlobal("fetch", backend([{ ...chapter(1), draft_updated_at: instant }]).fetchMock);
    mount();
    const link = await screen.findByRole("link", { name: /进入第 1 章/u });
    expect(within(link).getByText(date)).toHaveAttribute("datetime", instant);
  });

  it.each(["创建", "规则选择", "成功后刷新"] as const)(
    "%s 确认项目不存在后撤销章节与创建入口，切换项目后恢复",
    async (source) => {
      const api = backend([chapter(1)]);
      if (source === "创建") api.setMode("project.not_found");
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
        if (input.includes(OTHER))
          return Promise.resolve(
            success([], { cursor: null, next_cursor: null, limit: 50, has_more: false })
          );
        if (
          (source === "规则选择" && input.includes("/rules?")) ||
          (source === "成功后刷新" && api.writes.length > 0 && input.includes("/chapters?"))
        )
          return Promise.resolve(failure("project.not_found", 404));
        return api.fetchMock(input, init);
      });
      const { view, element } = mount();
      await screen.findByRole("link", { name: /进入第 1 章/u });
      const form = fillForm();
      if (source !== "规则选择") fireEvent.click(form.getByRole("button", { name: "创建章节" }));
      expect(await screen.findByText("找不到这本书")).toBeVisible();
      expect(screen.queryByRole("link", { name: /进入第 1 章/u })).not.toBeInTheDocument();
      expect(screen.queryByRole("form", { name: "创建章节" })).not.toBeInTheDocument();
      expect(screen.queryByText(/仍可不选规则创建/u)).not.toBeInTheDocument();
      expect(push).not.toHaveBeenCalled();
      expect(api.writes).toHaveLength(source === "规则选择" ? 0 : 1);
      view.rerender(element(OTHER));
      expect(await screen.findByText("从第一章开始")).toBeVisible();
      expect(await screen.findByRole("form", { name: "创建章节" })).toBeVisible();
    }
  );

  it("规则确认项目已删除后立即重进页面，旧列表不能在重新确认项目之前开放创建", async () => {
    const api = backend([chapter(1)]);
    const held = deferred<Response>();
    let missing = false;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (input.includes("/rules?")) {
        missing = true;
        return Promise.resolve(failure("project.not_found", 404));
      }
      if (missing && input.includes("/chapters?")) return held.promise;
      return api.fetchMock(input, init);
    });
    const { client, view } = mount();
    await screen.findByRole("link", { name: /进入第 1 章/u });
    fillForm();
    await screen.findByText("找不到这本书");
    view.unmount();
    mount(PROJECT, client);
    try {
      expect.soft(screen.queryByRole("list", { name: "章节列表" })).not.toBeInTheDocument();
      expect.soft(screen.queryByRole("form", { name: "创建章节" })).not.toBeInTheDocument();
    } finally {
      held.resolve(failure("project.not_found", 404));
    }
    expect(await screen.findByText("找不到这本书")).toBeVisible();
  });

  it.each(["创建", "规则选择", "成功后刷新"])(
    "%s 的项目缺失信号在重新进入并取得新列表后解除",
    async (source) => {
      const api = backend([chapter(1)]);
      if (source === "创建") api.setMode("project.not_found");
      let recovered = false;
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
        if (
          !recovered &&
          ((source === "规则选择" && input.includes("/rules?")) ||
            (source === "成功后刷新" && api.writes.length > 0 && input.includes("/chapters?")))
        )
          return Promise.resolve(failure("project.not_found", 404));
        return api.fetchMock(input, init);
      });
      const { client, view } = mount();
      await screen.findByRole("link", { name: /进入第 1 章/u });
      const form = fillForm();
      if (source !== "规则选择") fireEvent.click(form.getByRole("button", { name: "创建章节" }));
      await screen.findByText("找不到这本书");
      view.unmount();
      recovered = true;
      mount(PROJECT, client);
      await waitFor(() => {
        expect(api.reads).toHaveLength(2);
      });
      expect(await screen.findByRole("link", { name: /进入第 1 章/u })).toBeVisible();
      expect(screen.getByRole("form", { name: "创建章节" })).toBeVisible();
      expect(push).not.toHaveBeenCalled();
    }
  );

  it("同批提交项目 404、503 后不能开放创建，只有新列表 GET 可以解除", async () => {
    const api = backend([chapter(1)]);
    const fetchMock = vi.fn(api.fetchMock);
    vi.stubGlobal("fetch", fetchMock);
    const { client } = mount();
    await screen.findByRole("link", { name: /进入第 1 章/u });
    const queryKey = qk.chapters(PROJECT);
    const cached = client.getQueryData(queryKey);
    fetchMock
      .mockResolvedValueOnce(failure("project.not_found", 404))
      .mockResolvedValueOnce(failure("system.dependency_unavailable", 503));
    await act(async () => {
      await client.refetchQueries({ queryKey });
      await client.refetchQueries({ queryKey });
    });
    expect(client.getQueryState(queryKey)?.error).toMatchObject({ httpStatus: 503 });
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(screen.getByText("找不到这本书")).toBeVisible();
    act(() => {
      client.setQueryData(queryKey, cached);
    });
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    await act(() => client.refetchQueries({ queryKey }));
    expect(await screen.findByRole("form", { name: "创建章节" })).toBeVisible();
    expect(screen.getByRole("link", { name: /进入第 1 章/u })).toBeVisible();
  });

  it.each(["留在原页", "重新进入"] as const)(
    "规则 404 后%s，更新的章节列表确认项目恢复，原章号可以刷新",
    async (mode) => {
      const api = backend([chapter(1)]);
      let ruleReads = 0;
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
        if (input.includes("/rules?") && ++ruleReads === 1)
          return Promise.resolve(failure("project.not_found", 404));
        return api.fetchMock(input, init);
      });
      const { client, view } = mount();
      await screen.findByRole("link", { name: /进入第 1 章/u });
      fillForm();
      await screen.findByText("找不到这本书");
      if (mode === "留在原页") {
        await act(() => client.refetchQueries({ queryKey: qk.chapters(PROJECT) }));
      } else {
        view.unmount();
        mount(PROJECT, client);
      }
      await screen.findByRole("link", { name: /进入第 1 章/u });
      fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
      expect(await screen.findByText("这一章还没有安排。")).toBeVisible();
      expect(ruleReads).toBe(2);
      expect(screen.queryByText("找不到这本书")).not.toBeInTheDocument();
      expect(screen.getByRole("form", { name: "创建章节" })).toBeVisible();
    }
  );

  it.each(["创建", "成功后刷新"] as const)(
    "%s 的项目 404 由同页新列表解除，恢复后不重复创建或导航",
    async (source) => {
      const api = backend([chapter(1)]);
      if (source === "创建") api.setMode("project.not_found");
      let recovered = false;
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
        if (!recovered && source === "成功后刷新" && api.writes.length > 0 && input.includes("/chapters?"))
          return Promise.resolve(failure("project.not_found", 404));
        return api.fetchMock(input, init);
      });
      const { client } = mount();
      await screen.findByRole("link", { name: /进入第 1 章/u });
      fireEvent.click(fillForm().getByRole("button", { name: "创建章节" }));
      await screen.findByText("找不到这本书");
      recovered = true;
      await act(() => client.refetchQueries({ queryKey: qk.chapters(PROJECT) }));
      expect(await screen.findByRole("form", { name: "创建章节" })).toBeVisible();
      expect(api.writes).toHaveLength(1);
      expect(push).not.toHaveBeenCalled();
    }
  );

  it("规则 404 之前已启动的列表刷新即使迟到成功也不能恢复项目", async () => {
    const api = backend([chapter(1)]);
    const stale = deferred<Response>();
    let block = true;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (input.includes("/rules?")) return Promise.resolve(failure("project.not_found", 404));
      if (block && input.includes("/chapters?") && api.reads.length > 0) return stale.promise;
      return api.fetchMock(input, init);
    });
    const { client } = mount();
    await screen.findByRole("link", { name: /进入第 1 章/u });
    const queryKey = qk.chapters(PROJECT);
    const request = client.refetchQueries({ queryKey });
    try {
      fillForm();
      await screen.findByText("找不到这本书");
    } finally {
      await act(async () => {
        block = false;
        stale.resolve(success([], { cursor: null, next_cursor: null, limit: 50, has_more: false }));
        await request;
      });
    }
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    await act(() => client.refetchQueries({ queryKey }));
    expect(await screen.findByRole("form", { name: "创建章节" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
    expect(await screen.findByText("找不到这本书")).toBeVisible();
  });

  it("已失效的并行规则读取在列表恢复后才返回项目 404，不能再次关闭创建", async () => {
    const api = backend([chapter(1)]);
    const stale = deferred<Response>();
    const started = deferred<undefined>();
    let missing = false;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (input.includes("/rules?")) {
        started.resolve(undefined);
        return stale.promise;
      }
      if (missing && input.includes("/chapters?")) return Promise.resolve(failure("project.not_found", 404));
      return api.fetchMock(input, init);
    });
    const { client } = mount();
    await screen.findByRole("link", { name: /进入第 1 章/u });
    const rules = readFreshRuleChapter(
      client,
      { projectId: PROJECT, chapterNumber: 2, volumeId: null },
      new AbortController().signal
    );
    const refresh = () => client.refetchQueries({ queryKey: qk.chapters(PROJECT) });
    try {
      await started.promise;
      missing = true;
      await act(refresh);
      expect(await screen.findByText("找不到这本书")).toBeVisible();
      missing = false;
      await act(refresh);
      expect(await screen.findByRole("form", { name: "创建章节" })).toBeVisible();
    } finally {
      await act(async () => {
        stale.resolve(failure("project.not_found", 404));
        await expect(rules).rejects.toThrow();
      });
    }
    expect(screen.queryByText("找不到这本书")).not.toBeInTheDocument();
    expect(screen.getByRole("form", { name: "创建章节" })).toBeVisible();
  });

  it("规则错误展示映射原因与脱敏编号，临时错误仍可不选规则创建", async () => {
    const api = backend();
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("/rules?")
        ? Promise.resolve(failure("system.dependency_unavailable", 503))
        : api.fetchMock(input, init)
    );
    mount();
    await screen.findByText("从第一章开始");
    const form = fillForm();
    const error = await form.findByRole("alert");
    expect(error).toHaveTextContent("服务暂时不可用，请稍后再试。");
    expect(error).toHaveTextContent("你也可以先创建章节");
    expect(error).toHaveTextContent("018f0000…0b05");
    expect(error).toHaveTextContent("018f0000…0b06");
    expect(error).not.toHaveTextContent(REQUEST);
    expect(error).not.toHaveTextContent(TRACE);
    fireEvent.click(form.getByRole("button", { name: "创建章节" }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledTimes(1);
    });
    expect(api.writes).toHaveLength(1);
  });

  it("章节条目被移除后，规则 404 仍要关闭创建并等待新列表", async () => {
    const api = backend([chapter(1)]);
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("/rules?")
        ? Promise.resolve(failure("project.not_found", 404))
        : api.fetchMock(input, init)
    );
    const { client } = mount();
    await screen.findByRole("link", { name: /进入第 1 章/u });
    act(() => {
      client.removeQueries({ queryKey: qk.chapters(PROJECT) });
    });
    await screen.findByText("章节加载失败");
    fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
    expect(await screen.findByText("找不到这本书")).toBeVisible();
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
  });

  it.each(["规则", "列表"] as const)(
    "等待 CSRF 时%s已提交项目 404，在 React 提交前也不得发送无规则创建",
    async (source) => {
      const api = backend([chapter(1)]);
      const csrf = deferred<Response>();
      const rules = deferred<Response>();
      const preparing = deferred<undefined>();
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
        if (input === "/api/auth/csrf") {
          preparing.resolve(undefined);
          return csrf.promise;
        }
        if (input.includes("/rules?")) return rules.promise;
        if (input.includes("/chapters?") && api.reads.length > 0)
          return Promise.resolve(failure("project.not_found", 404));
        return api.fetchMock(input, init);
      });
      const { client } = mount();
      await screen.findByRole("link", { name: /进入第 1 章/u });
      // 另一视图仍持有控制器，排除卸载碰巧中止发送。
      const { controller, release } = acquireChapterCreateOwner(PROJECT, client);
      try {
        fireEvent.click(fillForm().getByRole("button", { name: "创建章节" }));
        await preparing.promise;
        const submission = controller.submit();
        const queryKey = source === "规则" ? qk.rules(PROJECT, { chapter_number: 2 }) : qk.chapters(PROJECT);
        await act(async () => {
          const committed = client.refetchQueries({ queryKey, exact: true });
          if (source === "规则") rules.resolve(failure("project.not_found", 404));
          await committed;
          expect(client.getQueryState(queryKey)?.error).toMatchObject({ httpStatus: 404 });
          csrf.resolve(success({ csrf_token: "late" }));
          await submission;
        });
        expect(api.writes).toHaveLength(0);
        expect(controller.getSnapshot().kind).toBe("editing");
        expect(await screen.findByText("找不到这本书")).toBeVisible();
        expect(push).not.toHaveBeenCalled();
      } finally {
        csrf.resolve(success({ csrf_token: "late" }));
        rules.resolve(success([], { cursor: null, next_cursor: null, limit: 20, has_more: false }));
        release();
      }
    }
  );

  it("等待 CSRF 时规则读取确认项目已删除，停止尚未发送的无规则创建", async () => {
    const api = backend([chapter(1)]);
    const csrf = deferred<Response>();
    const rules = deferred<Response>();
    const fetchMock = vi.fn((input: string, init?: RequestInit) => {
      if (input === "/api/auth/csrf") return csrf.promise;
      if (input.includes("/rules?")) return rules.promise;
      return api.fetchMock(input, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await screen.findByRole("link", { name: /进入第 1 章/u });
    fireEvent.click(fillForm().getByRole("button", { name: "创建章节" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/auth/csrf", expect.anything());
    });
    rules.resolve(failure("project.not_found", 404));
    try {
      expect(await screen.findByText("找不到这本书")).toBeVisible();
    } finally {
      await act(async () => {
        csrf.resolve(success({ csrf_token: "late" }));
        await csrf.promise;
      });
    }
    expect(api.writes).toHaveLength(0);
    expect(push).not.toHaveBeenCalled();
  });

  it.each(["chapter.number_conflict", "rule.not_found"] as const)(
    "局部失败 %s 显示脱敏编号，保留章节和表单",
    async (code) => {
      const api = backend([chapter(1)]);
      api.setMode(code);
      vi.stubGlobal("fetch", api.fetchMock);
      mount();
      await screen.findByRole("link", { name: /进入第 1 章/u });
      const form = fillForm();
      fireEvent.click(form.getByRole("button", { name: "创建章节" }));
      const error = await form.findByRole("alert");
      expect(error).toHaveTextContent("请求编号");
      expect(error).toHaveTextContent("018f0000…0b05");
      expect(error).toHaveTextContent("追踪编号");
      expect(error).toHaveTextContent("018f0000…0b06");
      expect(error).not.toHaveTextContent(REQUEST);
      expect(error).not.toHaveTextContent(TRACE);
      expect(await screen.findByRole("link", { name: /进入第 1 章/u })).toBeVisible();
      expect(form.getByLabelText("章节号")).toBeEnabled();
      expect(form.queryByText("查看创建结果")).not.toBeInTheDocument();
    }
  );

  it("读取尚未完成时呈现加载态，不把未知列表当作空列表", async () => {
    const held = deferred<Response>();
    vi.stubGlobal("fetch", () => held.promise);
    mount();
    expect(screen.getByText("正在加载章节")).toBeVisible();
    expect(screen.queryByText("从第一章开始")).not.toBeInTheDocument();
    await act(async () => {
      held.resolve(success([], { cursor: null, next_cursor: null, limit: 50, has_more: false }));
      await Promise.resolve();
    });
    expect(await screen.findByText("从第一章开始")).toBeVisible();
  });

  it("空态把焦点交给创建区域，不出现范围外的筛选和删除动作", async () => {
    const api = backend();
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    expect(await screen.findByText("从第一章开始")).toBeVisible();
    expect(screen.queryByRole("list", { name: "章节列表" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "创建第一章" }));
    expect(screen.getByRole("region", { name: "创建章节" })).toHaveFocus();
    expect(screen.queryByText(/删除|排序|筛选/u)).not.toBeInTheDocument();
    expect(api.reads).toEqual([`/api/v1/projects/${PROJECT}/chapters?limit=50`]);
  });

  it("保留服务端顺序，展示摘要并按不透明 cursor 加载第二页", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => chapter(i + 1));
    rows[0] = {
      ...chapter(1),
      status: "DRAFTING",
      draft_substate: "paused",
      git_ref: "abcdef0",
      has_unpublished_draft: true,
      draft_updated_at: "2026-08-02T00:00:00.000Z"
    };
    const api = backend(rows);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    const first = await screen.findByRole("link", { name: "进入第 1 章：章节 1" });
    expect(first).toHaveAttribute("href", `/projects/${PROJECT}/chapters/${rows[0].id}`);
    expect(first).toHaveTextContent("生成草稿");
    expect(first).toHaveTextContent("生成已暂停");
    expect(first).toHaveTextContent("已有版本");
    expect(first).toHaveTextContent("有工作稿");
    expect(first).toHaveTextContent("2026-08-02");
    expect(screen.getAllByRole("listitem")).toHaveLength(50);
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByRole("link", { name: "进入第 51 章：章节 51" })).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(51);
    expect(api.reads[1]).toBe(`/api/v1/projects/${PROJECT}/chapters?limit=50&cursor=opaque-cursor`);
  });

  it("后续页临时失败保留已验证前缀，用户可以重试继续读取", async () => {
    const api = backend(Array.from({ length: 51 }, (_, i) => chapter(i + 1)));
    let failed = false;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (input.includes("cursor=") && !failed) {
        failed = true;
        return Promise.resolve(failure("system.dependency_unavailable", 503));
      }
      return api.fetchMock(input, init);
    });
    mount();
    await screen.findByRole("link", { name: "进入第 1 章：章节 1" });
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByText("更多章节加载失败")).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(50);
    fireEvent.click(screen.getByRole("button", { name: "重试加载更多" }));
    expect(await screen.findByRole("link", { name: "进入第 51 章：章节 51" })).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(51);
  });

  it.each([
    ["auth.session_expired", 401, "登录状态已失效"],
    ["project.not_found", 404, "找不到这本书"]
  ] as const)("后续页收到 %s 时隐藏旧行和创建表单", async (code, status, title) => {
    const api = backend(Array.from({ length: 51 }, (_, i) => chapter(i + 1)));
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("cursor=") ? Promise.resolve(failure(code, status)) : api.fetchMock(input, init)
    );
    mount();
    await screen.findByRole("link", { name: "进入第 1 章：章节 1" });
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.queryByRole("list", { name: "章节列表" })).not.toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "创建章节" })).not.toBeInTheDocument();
  });

  it("服务端确认前不插入行或导航，成功后以响应 ID 导航并刷新列表", async () => {
    const api = backend();
    const held = deferred<Response>();
    const responseReady = deferred<Response>();
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        void api.fetchMock(input, init).then(responseReady.resolve);
        return held.promise;
      }
      return api.fetchMock(input, init);
    });
    mount();
    await screen.findByText("从第一章开始");
    const form = fillForm();
    fireEvent.click(form.getByRole("button", { name: "创建章节" }));
    await waitFor(() => {
      expect(api.writes).toHaveLength(1);
    });
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: /新章节/u })).not.toBeInTheDocument();
    // backend 已持久化响应，但页面只可消费显式释放后的成功结果。
    const response = await responseReady.promise;
    await act(async () => {
      held.resolve(response);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith(`/projects/${PROJECT}/chapters/${CREATED}`);
    });
    expect(await screen.findAllByRole("link", { name: "进入第 2 章：新章节" })).toHaveLength(1);
    expect(push).toHaveBeenCalledTimes(1);
    // router.push 无完成回调；路由尚未切换时不能再次开放新建表单。
    expect(screen.queryByRole("form", { name: "创建章节" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "进入已创建章节" })).toHaveAttribute(
      "href",
      `/projects/${PROJECT}/chapters/${CREATED}`
    );
  });

  it("未知结果留在原页且无乐观行，显式继续使用同一 key、trace 和 body", async () => {
    const api = backend();
    api.setMode("unknown");
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    await screen.findByText("从第一章开始");
    const form = fillForm();
    fireEvent.click(form.getByRole("button", { name: "创建章节" }));
    expect(await form.findByText(/可能已经创建成功/u)).toBeVisible();
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: /新章节/u })).not.toBeInTheDocument();
    fireEvent.click(form.getByRole("button", { name: "查看创建结果" }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith(`/projects/${PROJECT}/chapters/${CREATED}`);
    });
    expect(api.writes).toHaveLength(2);
    expect(api.writes[1]).toEqual(api.writes[0]);
    expect(await screen.findAllByRole("link", { name: "进入第 2 章：新章节" })).toHaveLength(1);
  });

  it("创建已确认但列表刷新失败时，仍按响应 ID 进入章节", async () => {
    const api = backend();
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (api.writes.length > 0 && (init?.method ?? "GET") === "GET" && input.includes("/chapters?"))
        return Promise.resolve(failure("system.dependency_unavailable", 503));
      return api.fetchMock(input, init);
    });
    mount();
    await screen.findByText("从第一章开始");
    const form = fillForm();
    fireEvent.click(form.getByRole("button", { name: "创建章节" }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith(`/projects/${PROJECT}/chapters/${CREATED}`);
    });
    expect(api.writes).toHaveLength(1);
  });

  it("StrictMode 重放 effect 时只导航一次", async () => {
    const api = backend();
    vi.stubGlobal("fetch", api.fetchMock);
    const client = createAppQueryClient("browser");
    clients.add(client);
    render(
      createElement(
        StrictMode,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(WorkspaceProjectProvider, {
            project: project(),
            children: createElement(ChapterIndex)
          })
        )
      )
    );
    await screen.findByText("从第一章开始");
    const form = fillForm();
    fireEvent.click(form.getByRole("button", { name: "创建章节" }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith(`/projects/${PROJECT}/chapters/${CREATED}`);
    });
    expect(push).toHaveBeenCalledTimes(1);
    expect(api.writes).toHaveLength(1);
  });

  it.each(["chapter.number_conflict", "rule.not_found", "volume.not_found"] as const)(
    "%s 保留输入，不导航也不伪造章节",
    async (code) => {
      const api = backend();
      api.setMode(code);
      vi.stubGlobal("fetch", api.fetchMock);
      mount();
      await screen.findByText("从第一章开始");
      const form = fillForm();
      fireEvent.click(form.getByRole("button", { name: "创建章节" }));
      await form.findByRole("alert");
      expect(form.getByLabelText("章节标题")).toHaveValue("新章节");
      expect(push).not.toHaveBeenCalled();
      expect(screen.queryByRole("link", { name: /新章节/u })).not.toBeInTheDocument();
      expect(api.writes).toHaveLength(1);
    }
  );

  it.each([
    ["auth.session_expired", 401, "登录状态已失效"],
    ["project.not_found", 404, "找不到这本书"],
    ["system.dependency_unavailable", 503, "章节加载失败"]
  ] as const)("列表读取 %s 时展示正确状态", async (code, status, title) => {
    vi.stubGlobal("fetch", () => Promise.resolve(failure(code, status)));
    mount();
    expect(await screen.findByText(title)).toBeVisible();
    if (status === 503) expect(screen.getByRole("form", { name: "创建章节" })).toBeVisible();
    else expect(screen.queryByRole("form", { name: "创建章节" })).not.toBeInTheDocument();
  });

  it("项目切换时立即移除旧行与表单，迟到旧请求不触发新项目导航", async () => {
    const api = backend([chapter(1)]);
    const held = deferred<Response>();
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (init?.method === "POST") return held.promise;
      if (input.includes(OTHER))
        return Promise.resolve(success([], { cursor: null, next_cursor: null, limit: 50, has_more: false }));
      return api.fetchMock(input, init);
    });
    const { view, element } = mount();
    await screen.findByRole("link", { name: "进入第 1 章：章节 1" });
    const form = fillForm();
    fireEvent.click(form.getByRole("button", { name: "创建章节" }));
    await form.findByText("正在创建…");
    view.rerender(element(OTHER));
    expect(screen.queryByText("章节 1")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("新章节")).not.toBeInTheDocument();
    await act(async () => {
      held.resolve(success({ ...chapter(2, CREATED), title: "新章节" }, undefined, 201));
      await Promise.resolve();
    });
    await screen.findByText("从第一章开始");
    expect(push).not.toHaveBeenCalled();
  });

  it("成功通知与会话轮换交错时，退休会话不能触发旧章节导航", async () => {
    const api = backend();
    vi.stubGlobal("fetch", api.fetchMock);
    const session = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const client = session.getSnapshot().client;
    const { controller, release } = acquireChapterCreateOwner(PROJECT, client);
    const unsubscribe = controller.subscribe(() => {
      if (controller.getSnapshot().kind === "succeeded" && !isRetiredSessionQueryClient(client)) {
        clients.add(session.rotateSession().client);
      }
    });
    try {
      mount(PROJECT, client);
      await screen.findByText("从第一章开始");
      const form = fillForm();
      fireEvent.click(form.getByRole("button", { name: "创建章节" }));
      await waitFor(() => {
        expect(isRetiredSessionQueryClient(client)).toBe(true);
      });
      expect(push).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      release();
    }
  });

  it("同步导航失败保留已确认结果，允许用户再次进入而不重复创建", async () => {
    const api = backend();
    vi.stubGlobal("fetch", api.fetchMock);
    push.mockImplementationOnce(() => {
      throw new Error("router unavailable");
    });
    mount();
    await screen.findByText("从第一章开始");
    const form = fillForm();
    fireEvent.click(form.getByRole("button", { name: "创建章节" }));
    expect(await screen.findByText("章节已创建，但暂时无法进入详情。")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "再次进入章节" }));
    expect(push).toHaveBeenLastCalledWith(`/projects/${PROJECT}/chapters/${CREATED}`);
    expect(api.writes).toHaveLength(1);
  });

  it("详情路径拒绝 URL 注入，只接受 UUID", () => {
    expect(chapterDetailPath(PROJECT, CREATED.toUpperCase())).toBe(
      `/projects/${PROJECT}/chapters/${CREATED}`
    );
    expect(() => chapterDetailPath(PROJECT, "javascript:alert(1)")).toThrow();
    expect(() => chapterDetailPath("../other", CREATED)).toThrow();
  });
});
