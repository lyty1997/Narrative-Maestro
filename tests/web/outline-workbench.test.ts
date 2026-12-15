// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲工作台的页面装配、选择生命周期与真实前端请求链。
 */

import type {
  OutlineNodeResource,
  OutlineTreeNodeResource,
  ProjectResource
} from "@narrative-maestro/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { OutlineWorkbench } from "../../apps/web/src/features/outline/outline-workbench.tsx";
import { WorkspaceProjectProvider } from "../../apps/web/src/features/workspace/project-context.tsx";

const PROJECT = "018f0000-0000-7000-8000-000000000f01";
const OTHER = "018f0000-0000-7000-8000-000000000f02";
const ROOT = "018f0000-0000-7000-8000-000000000f03";
const CHILD = "018f0000-0000-7000-8000-000000000f04";
const REQUEST = "018f0000-0000-7000-8000-000000000f05";
const TRACE = "018f0000-0000-7000-8000-000000000f06";
const clients = new Set<ReturnType<typeof createAppQueryClient>>();
const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
const originalLocks = Object.getOwnPropertyDescriptor(window.navigator, "locks");

function project(id = PROJECT): ProjectResource {
  return {
    id,
    title: "测试项目",
    template_id: "xuanhuan",
    status: "OUTLINE",
    guidance_level: "balanced",
    auto_advance: false,
    git_repo_ready: true,
    model_preferences: {},
    style_config: {},
    monthly_cost_limit_microunits: 30_000_000,
    currency: "CNY",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z"
  };
}

function resource(id: string, title: string, parentId: string | null, revision = 1): OutlineNodeResource {
  return {
    id,
    project_id: PROJECT,
    parent_id: parentId,
    order_index: 0,
    node_type: "act",
    title,
    body: "",
    metadata: {},
    revision
  };
}

function envelope(data: unknown): Response {
  return new Response(JSON.stringify({ data, meta: { request_id: REQUEST, trace_id: TRACE } }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function failure(code: string, status: number, current?: unknown): Response {
  return new Response(
    JSON.stringify({
      error_code: code,
      params: {},
      request_id: REQUEST,
      trace_id: TRACE,
      ...(current === undefined ? {} : { current })
    }),
    {
      status,
      headers: { "content-type": "application/json" }
    }
  );
}

function flat(node: OutlineTreeNodeResource): OutlineNodeResource {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 从树节点中提取单节点字段。
  const { children, ...fields } = node;
  return fields;
}

function backend(initial: OutlineTreeNodeResource[] = []) {
  let nodes = initial;
  const writes: { url: string; body: Record<string, unknown>; key: string | null }[] = [];
  const find = (id: string): OutlineTreeNodeResource | undefined => {
    const pending = [...nodes];
    while (pending.length > 0) {
      const current = pending.pop();
      if (!current) break;
      if (current.id === id) return current;
      pending.push(...current.children);
    }
    return undefined;
  };
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
    if (url === `/api/v1/projects/${PROJECT}/outline`)
      return Promise.resolve(envelope({ project_id: PROJECT, nodes }));
    if (url === `/api/v1/projects/${OTHER}/outline`)
      return Promise.resolve(envelope({ project_id: OTHER, nodes: [] }));
    const method = init?.method ?? "GET";
    const body: Record<string, unknown> =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const headers = new Headers(init?.headers);
    writes.push({ url, body, key: headers.get("Idempotency-Key") });
    if (url === `/api/v1/projects/${PROJECT}/outlines` && method === "POST") {
      const parentId = typeof body["parent_id"] === "string" ? body["parent_id"] : null;
      const id = parentId === null ? ROOT : CHILD;
      const created = { ...resource(id, String(body["title"]), parentId), children: [] };
      if (parentId === null) nodes = [...nodes, created];
      else {
        const parent = find(parentId);
        if (!parent) return Promise.resolve(failure("outline.not_found", 404));
        parent.children.push(created);
      }
      return Promise.resolve(envelope(flat(created)));
    }
    const match = /^\/api\/v1\/outlines\/([^/]+)(\/delete)?$/u.exec(url);
    const selected = match?.[1] === undefined ? undefined : find(match[1]);
    if (!selected) return Promise.resolve(failure("outline.not_found", 404));
    if (body["revision"] !== selected.revision)
      return Promise.resolve(failure("outline.revision_conflict", 409, flat(selected)));
    if (match?.[2] === "/delete" && method === "POST") {
      if (selected.children.length > 0) return Promise.resolve(failure("outline.has_children", 409));
      if (selected.parent_id === null) nodes = nodes.filter((item) => item.id !== selected.id);
      else {
        const parent = find(selected.parent_id);
        if (parent) parent.children = parent.children.filter((item) => item.id !== selected.id);
      }
      return Promise.resolve(
        envelope({ deleted: true, outline_id: selected.id, revision: selected.revision + 1 })
      );
    }
    if (method === "PATCH") {
      for (const field of ["title", "body", "order_index", "metadata"] as const) {
        if (body[field] !== undefined) Object.assign(selected, { [field]: body[field] });
      }
      selected.revision += 1;
      return Promise.resolve(envelope(flat(selected)));
    }
    throw new Error(`意外请求 ${method} ${url}`);
  });
  return {
    fetchMock,
    writes,
    find,
    setNodes: (next: OutlineTreeNodeResource[]) => {
      nodes = next;
    }
  };
}

function mount(id = PROJECT, client = createAppQueryClient("browser")) {
  clients.add(client);
  const view = render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(WorkspaceProjectProvider, {
        project: project(id),
        children: createElement(OutlineWorkbench)
      })
    )
  );
  return { client, view };
}

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
  });
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    }
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    }
  });
});

afterEach(async () => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  if (originalShowModal === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  else Object.defineProperty(HTMLDialogElement.prototype, "showModal", originalShowModal);
  if (originalClose === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  else Object.defineProperty(HTMLDialogElement.prototype, "close", originalClose);
  if (originalLocks === undefined) Reflect.deleteProperty(window.navigator, "locks");
  else Object.defineProperty(window.navigator, "locks", originalLocks);
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
  window.localStorage.clear();
});

describe("Outline workspace page", () => {
  it.each(["目标匹配", "内容分叉", "节点消失"])(
    "未知 PATCH 后重新读取：%s，只发一次写请求",
    async (outcome) => {
      const root = { ...resource(ROOT, "节点甲", null), children: [] };
      const api = backend([root]);
      const patch = vi.fn(() => Promise.reject(new TypeError("响应丢失")));
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
        init?.method === "PATCH" ? patch() : api.fetchMock(url, init)
      );
      mount();
      fireEvent.click(await screen.findByRole("button", { name: "节点甲" }));
      fireEvent.change(screen.getByLabelText("正文"), { target: { value: "我的修改" } });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      const oldRetry = await screen.findByRole("button", { name: "确认后再次保存" });
      const updated = { ...root, revision: 2, body: outcome === "目标匹配" ? "我的修改" : "其他作者" };
      api.setNodes(outcome === "节点消失" ? [] : [updated]);
      fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
      if (outcome === "目标匹配") {
        await waitFor(() => expect(screen.getByLabelText("正文")).toBeEnabled());
        expect(screen.getByLabelText("正文")).toHaveValue("我的修改");
      } else if (outcome === "内容分叉") {
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByText(/我的修改/u)).toBeInTheDocument();
        expect(within(dialog).getByText(/其他作者/u)).toBeInTheDocument();
      } else {
        const retained = await screen.findByRole("region", { name: "不在当前树中的节点操作" });
        expect(within(retained).getByText(/我的修改/u)).toBeInTheDocument();
        expect(within(retained).queryByRole("button", { name: "重新读取结果" })).toBeNull();
      }
      expect(screen.queryByRole("button", { name: "确认后再次保存" })).toBeNull();
      fireEvent.click(oldRetry);
      expect(patch).toHaveBeenCalledTimes(1);
    }
  );

  it("权威树移除未编辑节点后立即释放会话订阅", async () => {
    const api = backend([{ ...resource(ROOT, "将消失的节点", null), children: [] }]);
    vi.stubGlobal("fetch", api.fetchMock);
    const { client } = mount();
    const choose = await screen.findByRole("button", { name: "将消失的节点" });
    const cache = client.getQueryCache();
    const subscribe = cache.subscribe.bind(cache);
    const releases: (() => void)[] = [];
    vi.spyOn(cache, "subscribe").mockImplementation((listener) => {
      const release = vi.fn(subscribe(listener));
      releases.push(release);
      return release;
    });
    fireEvent.click(choose);
    await screen.findByRole("form", { name: "编辑大纲节点" });
    expect(releases).toHaveLength(1);
    api.setNodes([]);
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await screen.findByRole("button", { name: "创建首个节点" });
    await waitFor(() => {
      expect(releases[0]).toHaveBeenCalledOnce();
    });
    expect(screen.queryByRole("form", { name: "编辑大纲节点" })).toBeNull();
  });

  it.each(["保存", "确认删除"])("同一事件中切换节点后，旧表单不能%s，重新选中仍有草稿", async (action) => {
    const api = backend([
      { ...resource(ROOT, "节点甲", null), children: [] },
      { ...resource(CHILD, "节点乙", null), order_index: 1, children: [] }
    ]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "节点甲" }));
    const form = screen.getByRole("form", { name: "编辑大纲节点" });
    fireEvent.change(within(form).getByLabelText("正文"), { target: { value: "甲的草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
    const oldAction = screen.getByRole("button", { name: action });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "节点乙" }));
      fireEvent.click(oldAction);
      await Promise.resolve();
    });
    expect(api.writes).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /节点甲/u }));
    expect(screen.getByDisplayValue("甲的草稿")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(api.find(ROOT)?.body).toBe("甲的草稿");
    });
  });

  it.each(["保存", "确认删除", "保存时断线"])("%s 后发现节点消失，显示原始草稿且只写一次", async (action) => {
    const api = backend([{ ...resource(ROOT, "原节点", null), children: [] }]);
    const writes = vi.fn();
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url.startsWith(`/api/v1/outlines/${ROOT}`)) {
        writes();
        if (action === "保存时断线") return Promise.reject(new TypeError("响应丢失"));
      }
      return api.fetchMock(url, init);
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "原节点" }));
    const form = screen.getByRole("form", { name: "编辑大纲节点" });
    fireEvent.change(within(form).getByLabelText("正文"), { target: { value: "可复制的本地正文" } });
    api.setNodes([]);
    if (action === "确认删除") fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
    const submit = screen.getByRole("button", { name: action === "确认删除" ? action : "保存" });
    fireEvent.click(submit);
    const retained = await screen.findByRole("region", { name: "不在当前树中的节点操作" });
    expect(within(retained).getByText(/可复制的本地正文/u)).toBeVisible();
    expect(screen.queryByRole("form", { name: "编辑大纲节点" })).toBeNull();
    fireEvent.click(submit);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it.each(["保存", "确认删除"])(
    "%s 返回 404 后树暂时读取失败，旧入口关闭且本地正文可复制",
    async (action) => {
      const api = backend([{ ...resource(ROOT, "原节点", null), children: [] }]);
      let rejectRead = false;
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
        rejectRead && url === `/api/v1/projects/${PROJECT}/outline`
          ? Promise.resolve(failure("system.unknown", 500))
          : api.fetchMock(url, init)
      );
      mount();
      fireEvent.click(await screen.findByRole("button", { name: "原节点" }));
      fireEvent.change(screen.getByLabelText("正文"), { target: { value: "需要取回的正文" } });
      api.setNodes([]);
      rejectRead = true;
      if (action === "确认删除") fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
      fireEvent.click(screen.getByRole("button", { name: action }));
      await screen.findByText("大纲加载失败");
      expect(screen.getByText(/需要取回的正文/u)).toBeVisible();
      expect(screen.queryByRole("button", { name: action })).toBeNull();
      rejectRead = false;
      fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
      const retained = await screen.findByRole("region", { name: "不在当前树中的节点操作" });
      expect(within(retained).getByText(/需要取回的正文/u)).toBeVisible();
      expect(api.writes).toHaveLength(1);
    }
  );

  it("删除已生效但权威树尚在读取时，旧父节点不能批准子节点创建", async () => {
    const api = backend([{ ...resource(ROOT, "原父节点", null), children: [] }]);
    let finishRead: (() => void) | undefined;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === `/api/v1/projects/${PROJECT}/outline` && api.writes.length > 0 && !finishRead) {
        await new Promise<void>((resolve) => {
          finishRead = resolve;
        });
      }
      return api.fetchMock(url, init);
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "原父节点" }));
    fireEvent.click(screen.getByRole("button", { name: "新建节点" }));
    const form = screen.getByRole("form", { name: "创建大纲节点" });
    fireEvent.change(within(form).getByLabelText("标题"), { target: { value: "子节点" } });
    fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(finishRead).toBeDefined();
    });
    try {
      await act(async () => {
        fireEvent.submit(form);
        await Promise.resolve();
      });
      expect(api.writes.map(({ url }) => url)).toEqual([`/api/v1/outlines/${ROOT}/delete`]);
    } finally {
      await act(async () => {
        finishRead?.();
        await Promise.resolve();
      });
    }
    await waitFor(() => expect(within(form).getByRole("button", { name: "创建节点" })).toBeDisabled());
  });

  it("删除响应丢失并读回叶子后离页，回到同一会话以冻结的身份和正文继续", async () => {
    const api = backend([{ ...resource(ROOT, "待删除", null), children: [] }]);
    const attempts: { key: string | null; trace: string | null; body: RequestInit["body"] }[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url === `/api/v1/outlines/${ROOT}/delete`) {
        const headers = new Headers(init?.headers);
        attempts.push({
          key: headers.get("Idempotency-Key"),
          trace: headers.get("X-Trace-Id"),
          body: init?.body
        });
        if (attempts.length === 1) return Promise.reject(new TypeError("响应丢失"));
      }
      return api.fetchMock(url, init);
    });
    const first = mount();
    fireEvent.click(await screen.findByRole("button", { name: "待删除" }));
    fireEvent.change(screen.getByLabelText("正文"), { target: { value: "删除前的草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await screen.findByRole("button", { name: "继续确认删除" });
    first.view.unmount();
    const other = mount(OTHER, first.client);
    await screen.findByRole("button", { name: "创建首个节点" });
    expect(screen.queryByText(/删除前的草稿/u)).toBeNull();
    other.view.unmount();
    const otherLogin = mount();
    fireEvent.click(await screen.findByRole("button", { name: "待删除" }));
    expect(screen.getByRole("button", { name: "删除节点" })).toBeEnabled();
    otherLogin.view.unmount();
    mount(PROJECT, first.client);
    fireEvent.click(await screen.findByRole("button", { name: /待删除/u }));
    const resume = await screen.findByRole("button", { name: "继续确认删除" });
    expect(screen.getByDisplayValue("删除前的草稿")).toBeDisabled();
    expect(attempts).toHaveLength(1);
    fireEvent.click(resume);
    await screen.findByRole("region", { name: "已确认的删除" });
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.key).toMatch(/^outline\.delete:/u);
    expect(attempts[0]?.trace).toBeTruthy();
    expect(attempts[1]).toEqual(attempts[0]);
    expect(api.find(ROOT)).toBeUndefined();
  });

  it.each(["删除响应", "写后树读取"])("等待%s时离页，返回后能以只读请求确认已消失的节点", async (phase) => {
    const api = backend([{ ...resource(ROOT, "将被删除", null), children: [] }]);
    let release: (() => void) | undefined;
    let heldSignal: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const response = await api.fetchMock(url, init);
      if (
        !release &&
        api.writes.length === 1 &&
        (phase === "删除响应" ? url.endsWith("/delete") : url.endsWith("/outline"))
      ) {
        heldSignal = init?.signal;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return response;
    });
    const first = mount();
    fireEvent.click(await screen.findByRole("button", { name: "将被删除" }));
    fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    try {
      await waitFor(() => {
        expect(heldSignal).toBeTruthy();
      });
      first.view.unmount();
      expect(heldSignal?.aborted).toBe(true);
    } finally {
      await act(async () => {
        release?.();
        await Promise.resolve();
      });
    }
    const second = mount(PROJECT, first.client);
    fireEvent.click(await screen.findByRole("button", { name: "重新读取" }));
    await screen.findByRole("button", { name: "创建首个节点" });
    if (phase === "删除响应") {
      fireEvent.click(await screen.findByRole("button", { name: "重新读取删除结果" }));
    }
    const confirmation = await screen.findByRole("region", { name: "已确认的删除" });
    expect(within(confirmation).getByText("节点删除已确认。")).toBeVisible();
    fireEvent.click(within(confirmation).getByRole("button", { name: "关闭" }));
    second.view.unmount();
    mount(PROJECT, first.client);
    await screen.findByRole("button", { name: "创建首个节点" });
    expect(screen.queryByRole("region", { name: "已确认的删除" })).toBeNull();
    expect(api.writes).toHaveLength(1);
  });

  it.each(["响应已丢失", "仍在等待响应"])(
    "创建已落库但%s时离页，返回后只允许显式原身份确认",
    async (phase) => {
      const api = backend();
      const attempts: { key: string | null; trace: string | null; body: RequestInit["body"] }[] = [];
      const committed = new Map<string | null, Response>();
      let finish: (() => void) | undefined;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url !== `/api/v1/projects/${PROJECT}/outlines` || init?.method !== "POST")
          return api.fetchMock(url, init);
        const headers = new Headers(init.headers);
        const key = headers.get("Idempotency-Key");
        attempts.push({ key, trace: headers.get("X-Trace-Id"), body: init.body });
        const replay = committed.get(key);
        if (replay) return replay.clone();
        const response = await api.fetchMock(url, init);
        committed.set(key, response);
        if (phase === "仍在等待响应") {
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return response.clone();
        }
        throw new TypeError("响应丢失");
      });
      const first = mount();
      fireEvent.click(await screen.findByRole("button", { name: "创建首个节点" }));
      const form = within(screen.getByRole("form", { name: "创建大纲节点" }));
      fireEvent.change(form.getByLabelText("标题"), { target: { value: "无显式排序" } });
      fireEvent.click(form.getByRole("button", { name: "创建节点" }));
      await waitFor(() => {
        expect(committed.size).toBe(1);
      });
      if (phase === "响应已丢失") await screen.findByRole("button", { name: "继续确认" });
      first.view.unmount();
      act(() => {
        finish?.();
      });
      const other = mount(OTHER, first.client);
      await screen.findByRole("button", { name: "新建节点" });
      expect(screen.queryByRole("button", { name: "继续确认" })).toBeNull();
      other.view.unmount();
      const freshSession = mount();
      await screen.findByRole("button", { name: "新建节点" });
      expect(screen.queryByRole("button", { name: "继续确认" })).toBeNull();
      freshSession.view.unmount();
      mount(PROJECT, first.client);
      const resume = await screen.findByRole("button", { name: "继续确认" });
      expect(attempts).toHaveLength(1);
      expect(screen.getByDisplayValue("无显式排序")).toBeDisabled();
      fireEvent.click(resume);
      await screen.findByRole("form", { name: "编辑大纲节点" });
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(attempts[0]);
      expect(attempts[0]?.key).toMatch(/^outline\.create:/u);
      expect(attempts[0]?.trace).toBeTruthy();
      expect(committed.size).toBe(1);
    }
  );

  it("跨页恢复创建后遇到排序冲突，显示错误并在收起再打开后保留草稿父节点", async () => {
    const api = backend([{ ...resource(ROOT, "父卷", null), children: [] }]);
    const post = vi
      .fn<() => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError("响应丢失"))
      .mockResolvedValueOnce(failure("outline.order_conflict", 409));
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.endsWith("/outlines") && init?.method === "POST" ? post() : api.fetchMock(input, init)
    );
    const { view, client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "父卷" }));
    fireEvent.click(screen.getByRole("button", { name: "新建节点" }));
    const form = within(screen.getByRole("form", { name: "创建大纲节点" }));
    fireEvent.change(form.getByLabelText("标题"), { target: { value: "保留的子节点" } });
    fireEvent.click(form.getByRole("button", { name: "创建节点" }));
    await form.findByRole("button", { name: "继续确认" });
    view.unmount();
    mount(PROJECT, client);
    fireEvent.click(await screen.findByRole("button", { name: "继续确认" }));
    await screen.findByText(/大纲节点顺序发生冲突/u);
    expect(screen.getByLabelText("标题")).toHaveValue("保留的子节点");
    expect(screen.getByLabelText("父节点")).toHaveValue(ROOT);
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.queryByRole("form", { name: "创建大纲节点" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "新建节点" }));
    expect(screen.getByLabelText("父节点")).toHaveValue(ROOT);
    expect(screen.getByText(/大纲节点顺序发生冲突/u)).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("排序冲突后自动刷新失败，手动重读成功只清除刷新提示并保留草稿和冲突基线", async () => {
    const api = backend();
    let reads = 0;
    let writes = 0;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url.endsWith("/outlines") && init?.method === "POST") {
        writes++;
        api.setNodes([{ ...resource(ROOT, "已占用", null), children: [] }]);
        return Promise.resolve(failure("outline.order_conflict", 409));
      }
      if (url.endsWith("/outline") && ++reads === 2) return Promise.resolve(failure("system.unknown", 500));
      return api.fetchMock(url, init);
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "创建首个节点" }));
    const form = within(screen.getByRole("form", { name: "创建大纲节点" }));
    fireEvent.change(form.getByLabelText("标题"), { target: { value: "保留的草稿" } });
    fireEvent.change(form.getByLabelText("数字排序"), { target: { value: "0" } });
    fireEvent.click(form.getByRole("button", { name: "创建节点" }));
    await screen.findByText("大纲加载失败");
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await screen.findByRole("button", { name: "已占用" });
    const create = screen.getByRole("button", { name: "创建节点" });
    await waitFor(() => {
      expect(create).toBeEnabled();
      expect(screen.queryByText("权威树刷新失败，请重新读取大纲。")).toBeNull();
    });
    expect(screen.getByLabelText("标题")).toHaveValue("保留的草稿");
    expect(screen.getByLabelText("数字排序")).toHaveValue("0");
    expect(screen.getByText(/大纲节点顺序发生冲突/u)).toBeInTheDocument();
    act(() => {
      fireEvent.click(create);
    });
    expect(writes).toBe(1);
    expect(reads).toBe(3);
  });

  it("创建响应已确认后离页，只需重读大纲，读完再返回时不再提示刷新失败", async () => {
    const api = backend();
    let held: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url === `/api/v1/projects/${PROJECT}/outline` && api.writes.length > 0 && !held) {
        held = init?.signal;
        return new Promise<Response>((_, reject) => {
          held?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("离页", "AbortError"));
            },
            { once: true }
          );
        });
      }
      return api.fetchMock(url, init);
    });
    const first = mount();
    fireEvent.click(await screen.findByRole("button", { name: "创建首个节点" }));
    const form = within(screen.getByRole("form", { name: "创建大纲节点" }));
    fireEvent.change(form.getByLabelText("标题"), { target: { value: "已确认" } });
    fireEvent.click(form.getByRole("button", { name: "创建节点" }));
    await waitFor(() => {
      expect(held).toBeTruthy();
    });
    first.view.unmount();
    expect(held?.aborted).toBe(true);
    const second = mount(PROJECT, first.client);
    fireEvent.click(await screen.findByRole("button", { name: "重新读取大纲" }));
    await screen.findByRole("form", { name: "编辑大纲节点" });
    second.view.unmount();
    mount(PROJECT, first.client);
    await screen.findByRole("button", { name: "已确认" });
    expect(screen.queryByText("节点已创建，但权威树刷新失败。")).toBeNull();
    expect(api.writes).toHaveLength(1);
  });

  it("读取期间展示 loading，空树展示创建入口", async () => {
    let resolveRead: ((value: Response) => void) | undefined;
    const reading = new Promise<Response>((resolve) => {
      resolveRead = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => reading)
    );
    mount();
    expect(screen.getByText("正在读取大纲")).toBeInTheDocument();
    await act(async () => {
      resolveRead?.(envelope({ project_id: PROJECT, nodes: [] }));
      await Promise.resolve();
    });
    expect(await screen.findByRole("button", { name: "创建首个节点" })).toBeInTheDocument();
  });

  it.each([
    ["会话失效", "auth.session_expired", 401, "登录状态已失效"],
    ["项目缺失", "project.not_found", 404, "找不到该项目"],
    ["服务错误", "system.unknown", 500, "大纲加载失败"]
  ])("%s 时呈现对应页面状态", async (_label, code, status, title) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(failure(code, status)))
    );
    mount();
    expect(await screen.findByText(title)).toBeInTheDocument();
  });

  it("空树创建根和子节点，编辑四字段后删除叶子并清除选择", async () => {
    const api = backend();
    vi.stubGlobal("fetch", api.fetchMock);
    const { client } = mount();
    const otherTree = { project_id: OTHER, nodes: [] };
    client.setQueryData(qk.outlineTree(OTHER), otherTree);
    await waitFor(() => {
      const state = client.getQueryState(qk.outlineTree(PROJECT));
      if (state?.status === "error")
        throw state.error instanceof Error ? state.error : new Error("大纲读取失败");
      expect(state?.status).toBe("success");
    });
    fireEvent.click(await screen.findByRole("button", { name: "创建首个节点" }));
    let createForm = screen.getByRole("form", { name: "创建大纲节点" });
    expect(within(createForm).getByLabelText("标题")).toHaveFocus();
    expect(within(createForm).getByLabelText("正文")).toBeVisible();
    for (const label of ["数字排序", "节点类型", "Metadata JSON"]) {
      expect(within(createForm).getByLabelText(label)).not.toBeVisible();
    }
    fireEvent.change(within(createForm).getByLabelText("标题"), { target: { value: "第一幕" } });
    fireEvent.click(within(createForm).getByRole("button", { name: "创建节点" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "第一幕" })).toHaveAttribute("aria-pressed", "true")
    );
    fireEvent.click(screen.getByRole("button", { name: "新建节点" }));
    createForm = screen.getByRole("form", { name: "创建大纲节点" });
    expect(within(createForm).getByLabelText("父节点")).toHaveValue(ROOT);
    fireEvent.change(within(createForm).getByLabelText("标题"), { target: { value: "场景一" } });
    fireEvent.click(within(createForm).getByRole("button", { name: "创建节点" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "场景一" })).toHaveAttribute("aria-pressed", "true")
    );
    const edit = screen.getByRole("form", { name: "编辑大纲节点" });
    fireEvent.change(within(edit).getByLabelText("标题"), { target: { value: "场景二" } });
    fireEvent.change(within(edit).getByLabelText("正文"), { target: { value: "正文内容" } });
    expect(within(edit).getByLabelText("Metadata JSON")).not.toBeVisible();
    fireEvent.click(within(edit).getByText("更多设置（可选）"));
    expect(within(edit).getByLabelText("Metadata JSON")).toBeVisible();
    fireEvent.change(within(edit).getByLabelText("数字排序"), { target: { value: "7" } });
    fireEvent.change(within(edit).getByLabelText("Metadata JSON"), { target: { value: '{"tone":"明亮"}' } });
    fireEvent.click(within(edit).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "场景二" })).toHaveAttribute("aria-pressed", "true")
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("form", { name: "编辑大纲节点" })).getByRole("button", { name: "保存" })
      ).toBeEnabled()
    );
    fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "场景二" })).toBeNull();
    });
    expect(screen.getByRole("button", { name: "第一幕" })).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "编辑大纲节点" })).toBeNull();
    const patchWrite = api.writes.find((item) => item.url === `/api/v1/outlines/${CHILD}`);
    expect(patchWrite?.body).toEqual({
      revision: 1,
      title: "场景二",
      body: "正文内容",
      order_index: 7,
      metadata: { tone: "明亮" }
    });
    expect(patchWrite?.key).toBeNull();
    expect(api.writes.find((item) => item.url === `/api/v1/outlines/${CHILD}/delete`)?.body).toEqual({
      revision: 2
    });
    expect(client.getQueryData(qk.outlineTree(OTHER))).toBe(otherTree);
  });

  it("切换节点保留未保存表单；节点远端消失后清空选择并禁用旧写入口", async () => {
    const root = {
      ...resource(ROOT, "第一幕", null),
      children: [{ ...resource(CHILD, "场景一", ROOT), children: [] }]
    };
    const api = backend([root]);
    vi.stubGlobal("fetch", api.fetchMock);
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "第一幕" }));
    const edit = await screen.findByRole("form", { name: "编辑大纲节点" });
    fireEvent.change(within(edit).getByLabelText("标题"), { target: { value: "未保存内容" } });
    fireEvent.click(screen.getByRole("button", { name: "场景一" }));
    fireEvent.click(screen.getByRole("button", { name: /第一幕/ }));
    expect(
      within(await screen.findByRole("form", { name: "编辑大纲节点" })).getByLabelText("标题")
    ).toHaveValue("未保存内容");
    await act(async () => {
      client.setQueryData(qk.outlineTree(PROJECT), { project_id: PROJECT, nodes: [] });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByRole("form", { name: "编辑大纲节点" })).toBeNull();
    });
    expect(screen.getByText(/该节点已不在当前树中/)).toBeInTheDocument();
    expect(screen.getByText(/未保存内容/)).toBeInTheDocument();
    expect(api.writes).toHaveLength(0);
  });

  it("切换项目时释放旧操作和选择，不借用旧项目表单", async () => {
    const api = backend([{ ...resource(ROOT, "第一幕", null), children: [] }]);
    vi.stubGlobal("fetch", api.fetchMock);
    const { client, view } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "第一幕" }));
    const edit = await screen.findByRole("form", { name: "编辑大纲节点" });
    fireEvent.change(within(edit).getByLabelText("标题"), { target: { value: "项目一草稿" } });
    view.rerender(
      createElement(
        QueryClientProvider,
        { client },
        createElement(WorkspaceProjectProvider, {
          project: project(OTHER),
          children: createElement(OutlineWorkbench)
        })
      )
    );
    expect(await screen.findByRole("button", { name: "创建首个节点" })).toBeInTheDocument();
    expect(screen.queryByDisplayValue("项目一草稿")).toBeNull();
    expect(screen.queryByRole("form", { name: "编辑大纲节点" })).toBeNull();
    expect(api.writes).toHaveLength(0);
  });

  it("项目切换后迟到的创建响应不能重读旧项目或污染新项目", async () => {
    const api = backend();
    let settle: ((response: Response) => void) | undefined;
    let submitted = 0;
    const pending = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url === `/api/v1/projects/${PROJECT}/outlines` && init?.method === "POST") {
          submitted += 1;
          return pending;
        }
        return api.fetchMock(url, init);
      })
    );
    const { client, view } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "创建首个节点" }));
    const form = screen.getByRole("form", { name: "创建大纲节点" });
    fireEvent.change(within(form).getByLabelText("标题"), { target: { value: "迟到响应" } });
    fireEvent.click(within(form).getByRole("button", { name: "创建节点" }));
    await waitFor(() => {
      expect(submitted).toBe(1);
    });
    view.rerender(
      createElement(
        QueryClientProvider,
        { client },
        createElement(WorkspaceProjectProvider, {
          project: project(OTHER),
          children: createElement(OutlineWorkbench)
        })
      )
    );
    expect(await screen.findByRole("button", { name: "创建首个节点" })).toBeInTheDocument();
    const oldReads = api.fetchMock.mock.calls.filter(
      ([url]) => url === `/api/v1/projects/${PROJECT}/outline`
    ).length;
    await act(async () => {
      settle?.(envelope(resource(ROOT, "迟到响应", null)));
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(
      api.fetchMock.mock.calls.filter(([url]) => url === `/api/v1/projects/${PROJECT}/outline`)
    ).toHaveLength(oldReads);
    expect(screen.queryByText("迟到响应")).toBeNull();
    expect(client.getQueryData(qk.outlineTree(OTHER))).toEqual({ project_id: OTHER, nodes: [] });
    expect(submitted).toBe(1);
  });

  it("StrictMode 重放挂载后仍可创建并选择节点", async () => {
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
            children: createElement(OutlineWorkbench)
          })
        )
      )
    );
    fireEvent.click(await screen.findByRole("button", { name: "创建首个节点" }));
    const form = screen.getByRole("form", { name: "创建大纲节点" });
    fireEvent.change(within(form).getByLabelText("标题"), { target: { value: "严格模式节点" } });
    fireEvent.click(within(form).getByRole("button", { name: "创建节点" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "严格模式节点" })).toHaveAttribute("aria-pressed", "true");
    });
    expect(api.writes).toHaveLength(1);
  });

  it("父节点从权威树移除后，即使表单尚未重渲染也不发起新的子节点创建", async () => {
    const api = backend([{ ...resource(ROOT, "第一幕", null), children: [] }]);
    vi.stubGlobal("fetch", api.fetchMock);
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "第一幕" }));
    fireEvent.click(screen.getByRole("button", { name: "新建节点" }));
    const form = screen.getByRole("form", { name: "创建大纲节点" });
    expect(within(form).getByLabelText("父节点")).toHaveValue(ROOT);
    fireEvent.change(within(form).getByLabelText("标题"), { target: { value: "迟到子节点" } });
    await act(async () => {
      client.setQueryData(qk.outlineTree(PROJECT), { project_id: PROJECT, nodes: [] });
      fireEvent.submit(form);
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(api.writes).toHaveLength(0);
  });

  it("根节点创建时权威树已不可用，旧表单事件不发写请求", async () => {
    const api = backend();
    vi.stubGlobal("fetch", api.fetchMock);
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "创建首个节点" }));
    const form = screen.getByRole("form", { name: "创建大纲节点" });
    fireEvent.change(within(form).getByLabelText("标题"), { target: { value: "迟到根节点" } });
    await act(async () => {
      client.removeQueries({ queryKey: qk.outlineTree(PROJECT), exact: true });
      fireEvent.submit(form);
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(api.writes).toHaveLength(0);
  });

  it("父节点暂时不在缓存中时，未知结果仍只能按原身份继续确认", async () => {
    const api = backend([{ ...resource(ROOT, "第一幕", null), children: [] }]);
    const attempts: { body: string | null | undefined; key: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url === `/api/v1/projects/${PROJECT}/outlines` && init?.method === "POST") {
          attempts.push({
            body: typeof init.body === "string" ? init.body : null,
            key: new Headers(init.headers).get("Idempotency-Key")
          });
          if (attempts.length === 1) return Promise.reject(new TypeError("连接中断"));
        }
        return api.fetchMock(url, init);
      })
    );
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "第一幕" }));
    fireEvent.click(screen.getByRole("button", { name: "新建节点" }));
    const form = screen.getByRole("form", { name: "创建大纲节点" });
    fireEvent.change(within(form).getByLabelText("标题"), { target: { value: "待确认的子节点" } });
    fireEvent.click(within(form).getByRole("button", { name: "创建节点" }));
    const continueButton = await screen.findByRole("button", { name: "继续确认" });
    act(() => {
      client.setQueryData(qk.outlineTree(PROJECT), { project_id: PROJECT, nodes: [] });
    });
    fireEvent.click(continueButton);
    await waitFor(() => {
      expect(attempts).toHaveLength(2);
    });
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[0]?.key).toMatch(/^outline\.create:/u);
  });

  it("创建子节点收到父节点 404 后重读树，修改草稿也不能再向旧父节点写入", async () => {
    const api = backend([{ ...resource(ROOT, "将被删除的父节点", null), children: [] }]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "将被删除的父节点" }));
    fireEvent.click(screen.getByRole("button", { name: "新建节点" }));
    const form = within(screen.getByRole("form", { name: "创建大纲节点" }));
    fireEvent.change(form.getByLabelText("标题"), { target: { value: "子节点草稿" } });
    api.setNodes([]);
    fireEvent.click(form.getByRole("button", { name: "创建节点" }));
    await form.findByText("选中的父节点已不在当前树中，请重新选择。");
    fireEvent.change(form.getByLabelText("标题"), { target: { value: "调整后的子节点" } });
    expect(form.getByRole("button", { name: "创建节点" })).toBeDisabled();
    expect(api.writes).toHaveLength(1);
    fireEvent.change(form.getByLabelText("父节点"), { target: { value: "" } });
    fireEvent.click(form.getByRole("button", { name: "创建节点" }));
    await waitFor(() => {
      expect(api.find(ROOT)?.title).toBe("调整后的子节点");
    });
  });

  it("PATCH 冲突在切换节点后仍冻结；加载 current 零写请求，手工重做才发新 revision", async () => {
    const root = {
      ...resource(ROOT, "第一幕", null),
      children: [{ ...resource(CHILD, "场景一", ROOT), children: [] }]
    };
    const api = backend([root]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "第一幕" }));
    const edit = await screen.findByRole("form", { name: "编辑大纲节点" });
    fireEvent.change(within(edit).getByLabelText("标题"), { target: { value: "本地修改" } });
    const server = api.find(ROOT);
    if (!server) throw new Error("缺少测试节点");
    server.title = "服务端修改";
    server.revision = 2;
    fireEvent.click(within(edit).getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("本地修改");
    expect(screen.getByRole("dialog")).toHaveTextContent("服务端修改");
    fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
    fireEvent.click(screen.getByRole("button", { name: "场景一" }));
    fireEvent.click(screen.getByRole("button", { name: /第一幕/ }));
    fireEvent.click(await screen.findByRole("button", { name: "查看大纲冲突" }));
    const before = api.writes.length;
    fireEvent.click(screen.getByRole("button", { name: "加载服务端版本" }));
    expect(api.writes).toHaveLength(before);
    fireEvent.click(screen.getByRole("button", { name: "场景一" }));
    expect(screen.queryByText("有未完成操作")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /第一幕/ }));
    const loaded = await screen.findByRole("form", { name: "编辑大纲节点" });
    expect(within(loaded).getByLabelText("标题")).toHaveValue("服务端修改");
    fireEvent.change(within(loaded).getByLabelText("标题"), { target: { value: "手工重做" } });
    fireEvent.click(within(loaded).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(api.writes.filter((item) => item.url === `/api/v1/outlines/${ROOT}`)).toHaveLength(2);
    });
    expect(api.writes.at(-1)?.body).toEqual({ revision: 2, title: "手工重做" });
  });

  it("删除冲突加载 current 后，新确认使用 current revision 和新 key", async () => {
    const root = {
      ...resource(ROOT, "第一幕", null),
      children: [{ ...resource(CHILD, "场景一", ROOT), children: [] }]
    };
    const api = backend([root]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "场景一" }));
    await screen.findByRole("form", { name: "编辑大纲节点" });
    const server = api.find(CHILD);
    if (!server) throw new Error("缺少测试节点");
    server.title = "服务端场景";
    server.revision = 2;
    fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("服务端场景");
    const first = api.writes.at(-1);
    expect(first?.body).toEqual({ revision: 1 });
    const count = api.writes.length;
    fireEvent.click(screen.getByRole("button", { name: "加载服务端版本" }));
    expect(api.writes).toHaveLength(count);
    fireEvent.click(screen.getByRole("button", { name: "第一幕" }));
    fireEvent.click(screen.getByRole("button", { name: /场景一/ }));
    expect(screen.getByLabelText("标题")).toHaveValue("服务端场景");
    fireEvent.click(screen.getByRole("button", { name: "删除节点" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.writes.filter((item) => item.url.endsWith("/delete"))).toHaveLength(2);
    });
    const second = api.writes.at(-1);
    expect(second?.body).toEqual({ revision: 2 });
    expect(second?.key).not.toBe(first?.key);
  });
});
