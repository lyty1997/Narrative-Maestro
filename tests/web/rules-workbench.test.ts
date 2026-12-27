// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Rules 工作台的权威筛选与真实请求链。
 */
import type { ProjectResource, RuleResource } from "@narrative-maestro/shared";
import { readFileSync } from "node:fs";
import { onlineManager, QueryObserver, QueryClientProvider, type InfiniteData } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import type { RuleListPage } from "../../apps/web/src/features/rules/api.ts";
import * as ruleSessions from "../../apps/web/src/features/rules/selection-session.ts";
import { RulesWorkbench } from "../../apps/web/src/features/rules/rules-workbench.tsx";
import { WorkspaceProjectProvider } from "../../apps/web/src/features/workspace/project-context.tsx";

function openFilters(container: HTMLElement): HTMLElement {
  const summary = within(container).getByText(/^筛选章节/u);
  if (!summary.closest("details")?.open) fireEvent.click(summary);
  return container;
}

const PROJECT = "018f0000-0000-7000-8000-000000000901";
const OTHER = "018f0000-0000-7000-8000-000000000902";
const VOLUME = "018f0000-0000-7000-8000-000000000903";
const VOLUME_TWO = "018f0000-0000-7000-8000-000000000904";
const REQUEST = "018f0000-0000-7000-8000-000000000905";
const TRACE = "018f0000-0000-7000-8000-000000000906";
const clients = new Set<ReturnType<typeof createAppQueryClient>>();
const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
const originalLocks = Object.getOwnPropertyDescriptor(window.navigator, "locks");

function project(id = PROJECT): ProjectResource {
  return {
    id,
    title: "项目",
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
function rule(chapter: number, volume = VOLUME): RuleResource {
  return {
    id: `018f0000-0000-7000-8000-${String(chapter).padStart(12, "0")}`,
    project_id: PROJECT,
    volume_id: volume,
    chapter_number: chapter,
    detailed_outline: `细纲 ${chapter}`,
    writing_constraints: { pov: "first" },
    hook_design: { ending: "悬念" },
    revision: 1
  };
}
function success(data: unknown, cursor: string | null = null, next: string | null = null): Response {
  return new Response(
    JSON.stringify({
      data,
      page: { cursor, next_cursor: next, limit: 20, has_more: next !== null },
      meta: { request_id: REQUEST, trace_id: TRACE }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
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
    { status, headers: { "content-type": "application/json" } }
  );
}
function catalog() {
  return success({
    catalog_revision: 1,
    story_order_revision: 1,
    numbering: "per_volume",
    chapters: [],
    volumes: [
      { volume_id: VOLUME, volume_number: 1, title: "春山" },
      { volume_id: VOLUME_TWO, volume_number: 2, title: "归途" }
    ]
  });
}

function backend(initial: RuleResource[] = []) {
  let rows = initial;
  let patchMode: "normal" | "unknown-same" | "unknown-target" | "unknown-different" = "normal";
  let failCreateRefresh = false;
  let failNextRead = false;
  let failCreateResponse = false;
  const createOperations = new Map<string, RuleResource>();
  const writes: {
    method: string;
    body: Record<string, unknown>;
    key: string | null;
    trace: string | null;
  }[] = [];
  const reads: string[] = [];
  const fetchMock = vi.fn((input: string, init?: RequestInit) => {
    if (input === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-test" }));
    if (input === `/api/v1/projects/${PROJECT}/catalog?include_volumes=true`)
      return Promise.resolve(catalog());
    const url = new URL(input, "http://test");
    const method = init?.method ?? "GET";
    if (url.pathname === `/api/v1/projects/${PROJECT}/rules` && method === "GET") {
      reads.push(url.search);
      if (failNextRead) {
        failNextRead = false;
        return Promise.resolve(failure("system.unknown", 500));
      }
      const chapter = url.searchParams.get("chapter_number");
      const volume = url.searchParams.get("volume_id");
      const cursor = url.searchParams.get("cursor");
      const selected = rows
        .filter(
          (item) =>
            (chapter === null || item.chapter_number === Number(chapter)) &&
            (volume === null || item.volume_id === volume)
        )
        .toSorted((a, b) => a.chapter_number - b.chapter_number);
      const start = cursor === null ? 0 : Number(cursor);
      const page = selected.slice(start, start + 20);
      const next = start + 20 < selected.length ? String(start + 20) : null;
      return Promise.resolve(success(page, cursor, next));
    }
    if (url.pathname === `/api/v1/projects/${OTHER}/rules` && method === "GET")
      return Promise.resolve(success([]));
    const body: Record<string, unknown> =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    writes.push({
      method,
      body,
      key: new Headers(init?.headers).get("Idempotency-Key"),
      trace: new Headers(init?.headers).get("x-trace-id")
    });
    if (url.pathname === `/api/v1/projects/${PROJECT}/rules` && method === "POST") {
      const operationKey = new Headers(init?.headers).get("Idempotency-Key");
      const previous = operationKey === null ? undefined : createOperations.get(operationKey);
      if (previous !== undefined) return Promise.resolve(success(previous));
      const chapter = Number(body["chapter_number"]);
      const created = {
        ...rule(chapter, typeof body["volume_id"] === "string" ? body["volume_id"] : VOLUME),
        detailed_outline: String(body["detailed_outline"]),
        writing_constraints: body["writing_constraints"] as Record<string, unknown>,
        hook_design: body["hook_design"] as Record<string, unknown>
      };
      rows = [...rows, created];
      if (operationKey !== null) createOperations.set(operationKey, created);
      if (failCreateRefresh) failNextRead = true;
      if (failCreateResponse) {
        failCreateResponse = false;
        return Promise.reject(new TypeError("network"));
      }
      return Promise.resolve(success(created));
    }
    const id = /^\/api\/v1\/rules\/([^/]+)$/u.exec(url.pathname)?.[1];
    const current = rows.find((item) => item.id === id);
    if (current === undefined) return Promise.resolve(failure("rule.not_found", 404));
    if (body["revision"] !== current.revision)
      return Promise.resolve(failure("rule.revision_conflict", 409, current));
    const mode = patchMode;
    patchMode = "normal";
    if (mode === "unknown-same") return Promise.reject(new TypeError("network"));
    const patch = {
      ...current,
      ...(typeof body["detailed_outline"] === "string" ? { detailed_outline: body["detailed_outline"] } : {}),
      ...(body["writing_constraints"] === undefined
        ? {}
        : { writing_constraints: body["writing_constraints"] as Record<string, unknown> }),
      ...(body["hook_design"] === undefined
        ? {}
        : { hook_design: body["hook_design"] as Record<string, unknown> }),
      revision: current.revision + (Object.keys(body).length > 1 ? 1 : 0)
    };
    if (mode === "unknown-different") patch.detailed_outline = "别处修改";
    rows = rows.map((item) => (item.id === id ? patch : item));
    return mode === "normal" ? Promise.resolve(success(patch)) : Promise.reject(new TypeError("network"));
  });
  return {
    fetchMock,
    writes,
    reads,
    setRows: (next: RuleResource[]) => {
      rows = next;
    },
    patchMode: (mode: typeof patchMode) => {
      patchMode = mode;
    },
    getRows: () => rows,
    failCreateRefresh: () => {
      failCreateRefresh = true;
    },
    failCreateResponse: () => {
      failCreateResponse = true;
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
        children: createElement(RulesWorkbench)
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

describe("Rules 工作台", () => {
  it("已缓存的损坏页可以刷新，随后收到的 404 显示找不到项目", async () => {
    const client = createAppQueryClient("browser");
    const scope = { projectId: PROJECT, chapterNumber: null, volumeId: null };
    client.setQueryData(qk.rules(PROJECT), {
      pages: [{ scope, items: [rule(2), rule(1)], cursor: null, next_cursor: null }],
      pageParams: [null]
    });
    const read = vi.fn(() => Promise.resolve(failure("project.not_found", 404)));
    vi.stubGlobal("fetch", (path: string) =>
      path.includes("/catalog?") ? Promise.resolve(catalog()) : read()
    );
    mount(PROJECT, client);
    await screen.findByText("未能加载章节安排");
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await screen.findByText("找不到这本书");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("创建冲突后重试精确章节读取，保留表单并展示第一页以外的已有规则", async () => {
    const api = backend(Array.from({ length: 21 }, (_, i) => rule(i + 1)));
    const post = vi.fn(() => Promise.resolve(failure("rule.chapter_conflict", 409)));
    const exactReads: string[] = [];
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (init?.method === "POST" && input.endsWith("/rules")) return post();
      if (new URL(input, "http://test").searchParams.get("chapter_number") === "21") {
        exactReads.push(input);
        if (exactReads.length === 1) return Promise.resolve(failure("system.unknown", 500));
      }
      return api.fetchMock(input, init);
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "新建安排" }));
    const form = within(screen.getByRole("form", { name: "创建章节安排" }));
    fireEvent.change(form.getByLabelText("章节号"), { target: { value: "21" } });
    fireEvent.change(form.getByLabelText("本章细纲"), { target: { value: "未保存的细纲" } });
    fireEvent.click(form.getByRole("button", { name: "创建安排" }));
    await form.findByText(/暂时无法读取这章已有的安排/u);
    fireEvent.click(form.getByRole("button", { name: "重新加载这份安排" }));
    expect(await form.findByText(/第 21 章已有安排/u)).toBeVisible();
    expect(form.getByText("第1卷「春山」", { selector: "p" })).toBeVisible();
    expect(form.queryByText(VOLUME)).toBeNull();
    expect(form.getByLabelText("本章细纲")).toHaveValue("未保存的细纲");
    expect(exactReads).toHaveLength(2);
    expect(exactReads[1]).toBe(exactReads[0]);
    expect(api.reads).toHaveLength(2); // 初次列表和成功的精确读取。
    expect(post).toHaveBeenCalledOnce();
  });

  it("创建后的精确筛选离线暂停时保留待选择的规则，重连后按响应 ID 定位", async () => {
    const api = backend();
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const response = await api.fetchMock(url, init);
      if (init?.method === "POST") onlineManager.setOnline(false);
      return response;
    });
    const { client, view } = mount();
    try {
      const filters = within(openFilters(await screen.findByRole("form", { name: "筛选章节安排" })));
      fireEvent.change(filters.getByLabelText("章节号"), { target: { value: "4" } });
      fireEvent.change(filters.getByLabelText("按分卷筛选"), { target: { value: VOLUME } });
      fireEvent.click(filters.getByRole("button", { name: "应用筛选" }));
      const key = qk.rules(PROJECT, { chapter_number: 4, volume_id: VOLUME });
      await waitFor(() => {
        expect(client.getQueryState(key)?.status).toBe("success");
      });
      fireEvent.click(screen.getByRole("button", { name: "创建安排" }));
      const create = within(screen.getByRole("form", { name: "创建章节安排" }));
      fireEvent.change(create.getByLabelText("章节号"), { target: { value: "4" } });
      fireEvent.click(create.getByRole("button", { name: "创建安排" }));
      await waitFor(() => {
        expect(client.getQueryState(key)?.fetchStatus).toBe("paused");
      });
      expect(screen.queryByText(/权威列表没有返回/)).toBeNull();
      act(() => {
        onlineManager.setOnline(true);
      });
      await screen.findByRole("form", { name: "编辑章节安排" });
      expect(api.writes).toHaveLength(1);
    } finally {
      view.unmount();
      onlineManager.setOnline(true);
    }
  });

  it.each([
    ["project.not_found", 404, "找不到这本书"],
    ["auth.dev_provider_disabled", 403, "未能加载章节安排"],
    ["request.invalid_cursor", 400, "列表状态已失效，请刷新"]
  ] as const)("后续页 %s 停止使用旧数据和游标", async (code, status, title) => {
    const api = backend(Array.from({ length: 21 }, (_, index) => rule(index + 1)));
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("cursor=") ? Promise.resolve(failure(code, status)) : api.fetchMock(input, init)
    );
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "加载更多" }));
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
    expect(screen.queryByRole("button", { name: "新建安排" })).toBeNull();
    expect(screen.queryByRole("button", { name: /第 1 章/u })).toBeNull();
    if (code === "request.invalid_cursor") {
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      expect(await screen.findByRole("button", { name: /第 1 章/u })).toBeInTheDocument();
    }
  });
  it("后续页暂时不可用时保留已读行，手动重试可继续翻页", async () => {
    const api = backend(Array.from({ length: 21 }, (_, index) => rule(index + 1)));
    let rejectPage = true;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (rejectPage && input.includes("cursor=")) {
        rejectPage = false;
        return Promise.resolve(failure("system.unknown", 500));
      }
      return api.fetchMock(input, init);
    });
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const firstEdit = within(screen.getByRole("form", { name: "编辑章节安排" }));
    fireEvent.change(firstEdit.getByLabelText("本章细纲"), { target: { value: "未保存草稿" } });
    fireEvent.click(await screen.findByRole("button", { name: "加载更多" }));
    expect(await screen.findByText("未能加载更多安排，请重试。")).toBeInTheDocument();
    expect(client.getQueryState(qk.rules(PROJECT))).toMatchObject({
      status: "error",
      fetchStatus: "idle",
      isInvalidated: true,
      fetchMeta: { fetchMore: { direction: "forward" } }
    });
    expect(screen.getByRole("button", { name: /第 1 章/u })).toBeInTheDocument();
    expect(within(screen.getByRole("form", { name: "编辑章节安排" })).getByLabelText("本章细纲")).toHaveValue(
      "未保存草稿"
    );
    fireEvent.click(screen.getByRole("button", { name: /第 2 章/u }));
    const secondEdit = within(screen.getByRole("form", { name: "编辑章节安排" }));
    fireEvent.change(secondEdit.getByLabelText("本章细纲"), { target: { value: "分页失败后仍可保存" } });
    fireEvent.click(secondEdit.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(api.getRows()[1]?.detailed_outline).toBe("分页失败后仍可保存");
    });
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByRole("button", { name: /第 21 章/u })).toBeInTheDocument();
  });

  it("分页失败后若列表被显式失效，同一事件内旧表单不能写入", async () => {
    const api = backend(Array.from({ length: 21 }, (_, index) => rule(index + 1)));
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("cursor=") ? Promise.resolve(failure("system.unknown", 500)) : api.fetchMock(input, init)
    );
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = within(screen.getByRole("form", { name: "编辑章节安排" }));
    fireEvent.change(edit.getByLabelText("本章细纲"), { target: { value: "需要刷新" } });
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    await screen.findByText("未能加载更多安排，请重试。");
    expect(edit.getByRole("button", { name: "保存" })).toBeEnabled();
    await act(async () => {
      const invalidation = client.invalidateQueries({
        queryKey: qk.rules(PROJECT),
        exact: true,
        refetchType: "none"
      });
      fireEvent.click(edit.getByRole("button", { name: "保存" }));
      await invalidation;
    });
    expect(api.writes).toHaveLength(0);
  });

  it("代理返回 HTML 502 时仍可使用此前校验的规则页", async () => {
    const api = backend(Array.from({ length: 21 }, (_, index) => rule(index + 1)));
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("cursor=")
        ? Promise.resolve(new Response("<h1>Bad Gateway</h1>", { status: 502 }))
        : api.fetchMock(input, init)
    );
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByText("未能加载更多安排，请重试。")).toBeInTheDocument();
    expect(
      within(screen.getByRole("form", { name: "编辑章节安排" })).getByRole("button", { name: "保存" })
    ).toBeEnabled();
  });

  it.each([200, 401])("后续页 HTTP %s 返回 HTML 时不把旧规则当作权威数据", async (status) => {
    const api = backend(Array.from({ length: 21 }, (_, index) => rule(index + 1)));
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("cursor=")
        ? Promise.resolve(new Response("<h1>Invalid response</h1>", { status }))
        : api.fetchMock(input, init)
    );
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "加载更多" }));
    expect(await screen.findByText("未能加载章节安排")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /第 1 章/u })).toBeNull();
  });

  it("当前列表先于另一活动筛选刷新完毕时，PATCH 成功自动恢复可编辑的最新版本", async () => {
    const api = backend([rule(1)]);
    vi.stubGlobal("fetch", api.fetchMock);
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const key = qk.rules(PROJECT, { chapter_number: 2 });
    const initial = { pages: [], pageParams: [] };
    let release!: (value: typeof initial) => void;
    const otherRead = new Promise<typeof initial>((done) => {
      release = done;
    });
    client.setQueryData(key, initial);
    const other = new QueryObserver(client, {
      queryKey: key,
      queryFn: () => otherRead,
      staleTime: Infinity
    });
    const stop = other.subscribe(() => undefined);
    try {
      const edit = () => within(screen.getByRole("form", { name: "编辑章节安排" }));
      fireEvent.change(edit().getByLabelText("本章细纲"), { target: { value: "第一次" } });
      fireEvent.click(edit().getByRole("button", { name: "保存" }));
      await waitFor(() => {
        expect(client.getQueryState(key)?.fetchStatus).toBe("fetching");
        expect(
          client.getQueryData<InfiniteData<RuleListPage>>(qk.rules(PROJECT))?.pages[0]?.items[0]?.revision
        ).toBe(2);
        expect(client.getQueryState(qk.rules(PROJECT))?.fetchStatus).toBe("idle");
      });
      await act(async () => {
        release(initial);
        await otherRead;
      });
      await waitFor(() => expect(screen.getByText(/版本 2/u)).toBeInTheDocument());
      fireEvent.change(edit().getByLabelText("本章细纲"), { target: { value: "第二次" } });
      fireEvent.click(edit().getByRole("button", { name: "保存" }));
      await waitFor(() => {
        expect(api.writes.map((write) => write.body["revision"])).toEqual([1, 2]);
      });
    } finally {
      release(initial);
      stop();
    }
  });
  it("读取期间展示 loading，空列表显示创建入口", async () => {
    let resolveRead: ((response: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => {
      resolveRead = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => (url.includes("/catalog?") ? Promise.resolve(catalog()) : pending))
    );
    mount();
    expect(screen.getByText("正在打开章节安排")).toBeInTheDocument();
    resolveRead?.(success([]));
    expect(await screen.findByRole("button", { name: "创建安排" })).toBeInTheDocument();
  });

  it("页面只装配 feature owner，不直接发请求、改缓存或创建命令身份", () => {
    const source = readFileSync("apps/web/src/features/rules/rules-workbench.tsx", "utf8");
    expect(source).not.toMatch(
      /\bfetch\s*\(|setQueryData|setQueriesData|useMutation|createIdempotencyKey|qk\./u
    );
  });
  it.each([
    ["auth.session_expired", 401, "登录状态已失效"],
    ["project.not_found", 404, "找不到这本书"],
    ["system.unknown", 500, "未能加载章节安排"]
  ])("%s 显示对应页面状态", async (code, status, title) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(failure(code, status)))
    );
    mount();
    expect(await screen.findByText(title)).toBeInTheDocument();
  });

  it("非法筛选不发请求，不改变当前列表", async () => {
    const api = backend([rule(1)]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    expect(await screen.findByRole("button", { name: /第 1 章/u })).toBeInTheDocument();
    const before = api.reads.length;
    const filters = openFilters(screen.getByRole("form", { name: "筛选章节安排" }));
    fireEvent.change(within(filters).getByLabelText("章节号"), { target: { value: "-1" } });
    fireEvent.click(within(filters).getByRole("button", { name: "应用筛选" }));
    expect(screen.getByRole("alert")).toHaveTextContent("章节号必须");
    expect(api.reads).toHaveLength(before);
    expect(api.writes).toHaveLength(0);
  });

  it("分页和四种筛选切换只展示当前权威列表", async () => {
    const rows = Array.from({ length: 22 }, (_, index) =>
      rule(index + 1, index % 2 === 0 ? VOLUME : VOLUME_TWO)
    );
    const api = backend(rows);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "第 1 章" }));
    const selected1 = within(screen.getByRole("region", { name: "当前章节安排" }));
    expect(selected1.getByText(/第1卷「春山」/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: /第 21 章/u })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByRole("button", { name: /第 21 章/u })).toBeInTheDocument();
    const filters = openFilters(screen.getByRole("form", { name: "筛选章节安排" }));
    fireEvent.change(within(filters).getByLabelText("章节号"), { target: { value: "1" } });
    fireEvent.click(within(filters).getByRole("button", { name: "应用筛选" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /第 2 章/u })).toBeNull();
    });
    const volumeFilters = openFilters(await screen.findByRole("form", { name: "筛选章节安排" }));
    fireEvent.change(within(volumeFilters).getByLabelText("章节号"), { target: { value: "" } });
    fireEvent.change(within(volumeFilters).getByLabelText("按分卷筛选"), { target: { value: VOLUME_TWO } });
    fireEvent.click(within(volumeFilters).getByRole("button", { name: "应用筛选" }));
    fireEvent.click(await screen.findByRole("button", { name: "第 2 章" }));
    const selected2 = within(screen.getByRole("region", { name: "当前章节安排" }));
    expect(selected2.getByText(/第2卷「归途」/u)).toBeVisible();
    const combinedFilters = openFilters(screen.getByRole("form", { name: "筛选章节安排" }));
    fireEvent.change(within(combinedFilters).getByLabelText("章节号"), { target: { value: "2" } });
    fireEvent.click(within(combinedFilters).getByRole("button", { name: "应用筛选" }));
    await waitFor(() => {
      expect(
        api.reads.some(
          (search) => search.includes("chapter_number=2") && search.includes(`volume_id=${VOLUME_TWO}`)
        )
      ).toBe(true);
    });
    expect(api.reads.some((search) => search.includes("cursor=20"))).toBe(true);
  });

  it("常规写作只填章节号和细纲，收起高级设置仍须阻止有错的提交", async () => {
    const api = backend();
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "新建安排" }));
    const create = within(screen.getByRole("form", { name: "创建章节安排" }));
    expect(create.getByLabelText("章节号")).toHaveFocus();
    expect(create.getByLabelText("本章细纲")).toBeVisible();
    expect(create.getByLabelText("所属分卷")).not.toBeVisible();
    const settings = create.getByText("更多设置（可选）");
    const hook = create.getByLabelText("结尾想留下什么？");
    expect(hook).not.toBeVisible();
    fireEvent.change(create.getByLabelText("章节号"), { target: { value: "7" } });
    fireEvent.change(create.getByLabelText("本章细纲"), { target: { value: "末班车遇到旧相识。" } });
    fireEvent.click(settings);
    expect(hook).toBeVisible();
    fireEvent.change(hook, { target: { value: "太长".repeat(10_000) } });
    fireEvent.click(settings);
    expect(create.getByRole("alert")).toBeVisible();
    const submit = create.getByRole("button", { name: "创建安排" });
    expect(submit).toBeDisabled();
    expect(api.writes).toHaveLength(0);
    fireEvent.click(settings);
    fireEvent.change(hook, { target: { value: "最后一站" } });
    fireEvent.click(settings);
    fireEvent.click(submit);
    const edit = within(await screen.findByRole("form", { name: "编辑章节安排" }));
    expect(edit.getByLabelText("结尾想留下什么？")).not.toBeVisible();
    expect(edit.getByLabelText("本章细纲")).toHaveValue("末班车遇到旧相识。");
    expect(screen.getByRole("link", { name: "前往章节创作" })).toHaveAttribute(
      "href",
      `/projects/${PROJECT}/chapters`
    );
    expect(screen.getByRole("button", { name: "第 7 章" })).not.toHaveTextContent(VOLUME);
    expect(api.writes[0]?.body).toMatchObject({ volume_id: null, hook_design: { ending: "最后一站" } });
    fireEvent.change(edit.getByLabelText("本章细纲"), { target: { value: "换个视角。" } });
    fireEvent.click(edit.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(api.writes).toHaveLength(2);
    });
    expect(api.writes[1]?.body).not.toHaveProperty("hook_design");
    expect(api.writes[1]?.body).not.toHaveProperty("writing_constraints");
  });

  it.each(["改写", "原文", "删除"] as const)(
    "旧结尾清空后再输入或撤销，保存时按原键处理 %s",
    async (change) => {
      const preserved = {
        nested: { order: ["后", "先"] },
        author_intents: [
          { id: PROJECT, kind: "suspense", summary: "  暗号  " },
          { id: VOLUME, kind: "suspense", summary: "留白" }
        ]
      };
      const api = backend([
        {
          ...rule(1),
          writing_constraints: { author_note: "甲\r乙\r\n丙" },
          hook_design: { ending_hook: "旧结尾\r\n原句\r  ", ...preserved }
        }
      ]);
      vi.stubGlobal("fetch", api.fetchMock);
      mount();
      fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
      const edit = within(await screen.findByRole("form", { name: "编辑章节安排" }));
      const ending = edit.getByLabelText("结尾想留下什么？");
      fireEvent.change(ending, { target: { value: "" } });
      fireEvent.change(ending, { target: { value: "临时" } });
      fireEvent.click(edit.getByRole("button", { name: "撤销" }));
      expect(ending).toHaveValue("");
      if (change !== "删除") {
        fireEvent.change(ending, { target: { value: change === "原文" ? "旧结尾\n原句\n  " : "新结尾" } });
        fireEvent.click(edit.getByRole("button", { name: "撤销" }));
        fireEvent.click(edit.getByRole("button", { name: "重做" }));
      }
      if (change === "原文") {
        const note = edit.getByLabelText("想怎么讲？");
        fireEvent.change(note, { target: { value: "" } });
        fireEvent.change(note, { target: { value: "甲\n乙\n丙" } });
      }
      fireEvent.click(edit.getByRole("button", { name: "保存" }));
      await waitFor(() => {
        expect(api.writes).toHaveLength(1);
      });
      expect(api.writes[0]?.body).toEqual({
        revision: 1,
        ...(change === "原文"
          ? {}
          : { hook_design: change === "删除" ? preserved : { ...preserved, ending_hook: "新结尾" } })
      });
    }
  );

  it("细纲、要求和旧结尾选中首个重复行删除，撤销重做后提交剩余行的原始换行", async () => {
    const before = "甲\r\n甲\n乙",
      after = "甲\n乙";
    const api = backend([
      {
        ...rule(1),
        detailed_outline: before,
        writing_constraints: { author_note: before },
        hook_design: { ending_hook: before }
      }
    ]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = within(await screen.findByRole("form", { name: "编辑章节安排" }));
    for (const label of ["本章细纲", "想怎么讲？", "结尾想留下什么？"]) {
      const field = edit.getByLabelText<HTMLTextAreaElement>(label);
      field.setSelectionRange(0, 2);
      fireEvent(field, new InputEvent("beforeinput", { bubbles: true, inputType: "deleteByCut" }));
      fireEvent.input(field, {
        target: { value: after, selectionStart: 0, selectionEnd: 0 },
        inputType: "deleteByCut"
      });
    }
    for (const name of ["撤销", "重做", "保存"]) fireEvent.click(edit.getByRole("button", { name }));
    await waitFor(() => {
      expect(api.writes).toHaveLength(1);
    });
    expect(api.writes[0]?.body).toEqual({
      revision: 1,
      detailed_outline: after,
      writing_constraints: { author_note: after },
      hook_design: { ending_hook: after }
    });
  });

  it.each(["ending", "ending_hook"])("浏览器局部修改细纲、要求和 %s 时保留未编辑的混合换行", async (key) => {
    const before = "头🔑  \r\n中间\r尾\n  ";
    const initial = {
      ...rule(1),
      detailed_outline: before,
      writing_constraints: { pov: "first", author_note: before },
      hook_design: { [key]: before, nested: { value: "原\r\n样" } }
    };
    const api = backend([initial]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = within(await screen.findByRole("form", { name: "编辑章节安排" }));
    const set = (label: string, value: string) =>
      fireEvent.change(edit.getByLabelText(label), { target: { value } });
    set("本章细纲", "头🔑  \n中间\n尾\n  新");
    set("想怎么讲？", "改🔑  \n中间\n尾\n  ");
    set("结尾想留下什么？", "头🔑  \n新段\n尾\n  ");
    fireEvent.click(edit.getByRole("button", { name: "撤销" }));
    fireEvent.click(edit.getByRole("button", { name: "重做" }));
    fireEvent.click(edit.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(api.writes).toHaveLength(1);
    });
    expect(api.writes[0]?.body).toEqual({
      revision: 1,
      detailed_outline: before + "新",
      writing_constraints: { ...initial.writing_constraints, author_note: before.replace("头", "改") },
      hook_design: { ...initial.hook_design, [key]: before.replace("中间", "新段") }
    });
  });

  it("空列表创建默认卷规则，权威定位后完整 PATCH 且不携幂等 key", async () => {
    const api = backend();
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "创建安排" }));
    const create = screen.getByRole("form", { name: "创建章节安排" });
    fireEvent.change(within(create).getByLabelText("章节号"), { target: { value: "3" } });
    fireEvent.click(within(create).getByRole("button", { name: "创建安排" }));
    const edit = await screen.findByRole("form", { name: "编辑章节安排" });
    expect(await screen.findByText("补充本章细纲并保存，就能生成正文。")).toBeInTheDocument();
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "新细纲" } });
    fireEvent.change(within(edit).getByLabelText("想怎么讲？"), { target: { value: "用第三人称叙述。" } });
    fireEvent.change(within(edit).getByLabelText("结尾想留下什么？"), {
      target: { value: "新钩子" }
    });
    fireEvent.click(within(edit).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(api.writes.filter((write) => write.method === "PATCH")).toHaveLength(1);
    });
    expect(api.writes[0]?.key).toMatch(/^rule\.create:/u);
    expect(api.writes[0]?.body["volume_id"]).toBeNull();
    expect(api.writes[1]).toMatchObject({
      key: null,
      body: {
        revision: 1,
        detailed_outline: "新细纲",
        writing_constraints: { author_note: "用第三人称叙述。" },
        hook_design: { ending: "新钩子" }
      }
    });
  });

  it("创建已确认但列表刷新失败时，刷新后按响应 ID 定位", async () => {
    const api = backend();
    api.failCreateRefresh();
    vi.stubGlobal("fetch", api.fetchMock);
    const { client, view } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "创建安排" }));
    const create = screen.getByRole("form", { name: "创建章节安排" });
    fireEvent.change(within(create).getByLabelText("章节号"), { target: { value: "4" } });
    fireEvent.click(within(create).getByRole("button", { name: "创建安排" }));
    expect(await screen.findByText("未能加载章节安排")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByRole("form", { name: "编辑章节安排" })).toBeInTheDocument();
    view.unmount();
    mount(PROJECT, client);
    await screen.findByRole("button", { name: /第 4 章/u });
    expect(screen.queryByText("安排已创建，暂时看不到更新后的列表。")).toBeNull();
    expect(api.writes.filter((write) => write.method === "POST")).toHaveLength(1);
  });

  it("显式卷创建的未知结果在离页返回后继续确认仍复用原 key 和 body", async () => {
    const api = backend();
    api.failCreateResponse();
    vi.stubGlobal("fetch", api.fetchMock);
    const { view, client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "创建安排" }));
    const create = screen.getByRole("form", { name: "创建章节安排" });
    fireEvent.change(within(create).getByLabelText("章节号"), { target: { value: "5" } });
    fireEvent.change(within(create).getByLabelText("所属分卷"), {
      target: { value: VOLUME_TWO }
    });
    fireEvent.click(within(create).getByRole("button", { name: "创建安排" }));
    await within(create).findByRole("button", { name: "查看创建结果" });
    view.unmount();
    mount(PROJECT, client);
    fireEvent.click(await screen.findByRole("button", { name: "查看创建结果" }));
    expect(await screen.findByRole("form", { name: "编辑章节安排" })).toBeInTheDocument();
    const attempts = api.writes.filter((write) => write.method === "POST");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toEqual(attempts[1]);
    expect(attempts[0]?.body["volume_id"]).toBe(VOLUME_TWO);
    expect(api.getRows()).toHaveLength(1);
  });

  it.each(["查看创建结果", "重新加载这份安排"])(
    "跨页恢复创建后%s，展示已有规则并保留草稿",
    async (action) => {
      const api = backend([rule(1)]);
      let posts = 0;
      let exactReads = 0;
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
        if (input.endsWith("/rules") && init?.method === "POST") {
          if (++posts === 1 && action === "查看创建结果") return Promise.reject(new TypeError("响应丢失"));
          return Promise.resolve(failure("rule.chapter_conflict", 409));
        }
        if (input.includes("chapter_number=1") && ++exactReads === 1 && action === "重新加载这份安排")
          return Promise.resolve(failure("system.unknown", 500));
        return api.fetchMock(input, init);
      });
      const { view, client } = mount();
      fireEvent.click(await screen.findByRole("button", { name: "新建安排" }));
      const form = within(screen.getByRole("form", { name: "创建章节安排" }));
      fireEvent.change(form.getByLabelText("章节号"), { target: { value: "1" } });
      fireEvent.change(form.getByLabelText("本章细纲"), { target: { value: "作者草稿" } });
      fireEvent.click(form.getByRole("button", { name: "创建安排" }));
      await form.findByRole("button", { name: action });
      view.unmount();
      mount(PROJECT, client);
      fireEvent.click(await screen.findByRole("button", { name: action }));
      expect(await screen.findByText(/第 1 章已有安排/u)).toBeVisible();
      expect(screen.getByText("第1卷「春山」", { selector: "p" })).toBeVisible();
      expect(screen.getByLabelText("本章细纲")).toHaveValue("作者草稿");
      expect(posts).toBe(action === "查看创建结果" ? 2 : 1);
      fireEvent.click(screen.getByRole("button", { name: "收起" }));
      expect(screen.queryByRole("form", { name: "创建章节安排" })).toBeNull();
    }
  );

  it("从筛选清空选择时释放干净会话与订阅", async () => {
    const sessions = vi.spyOn(ruleSessions, "createRuleSelectionSession");
    const api = backend([rule(1), rule(2)]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const result = sessions.mock.results[0];
    if (result?.type !== "return") throw new Error("缺少选择会话");
    const dispose = vi.spyOn(result.value, "dispose");
    const filters = openFilters(screen.getByRole("form", { name: "筛选章节安排" }));
    fireEvent.change(within(filters).getByLabelText("章节号"), { target: { value: "2" } });
    fireEvent.click(within(filters).getByRole("button", { name: "应用筛选" }));
    await screen.findByRole("button", { name: /第 2 章/u });
    expect(dispose).toHaveBeenCalledTimes(1);
  });
  it("切换筛选后清空选中表单并保留未保存操作", async () => {
    const api = backend([rule(1), rule(2)]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "本地草稿" } });
    const filters = openFilters(screen.getByRole("form", { name: "筛选章节安排" }));
    fireEvent.change(within(filters).getByLabelText("章节号"), { target: { value: "2" } });
    fireEvent.click(within(filters).getByRole("button", { name: "应用筛选" }));
    expect(await screen.findByText(/本地草稿/u)).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "编辑章节安排" })).toBeNull();
    expect(api.writes).toHaveLength(0);
  });

  it("筛选切换尚未重绘时，旧列表不能重新授权旧表单写入", async () => {
    const api = backend([rule(1), rule(2)]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    const oldRule = await screen.findByRole("button", { name: /第 1 章/u });
    fireEvent.click(oldRule);
    const edit = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "未保存草稿" } });
    const filters = openFilters(screen.getByRole("form", { name: "筛选章节安排" }));
    fireEvent.change(within(filters).getByLabelText("章节号"), { target: { value: "2" } });
    await act(async () => {
      fireEvent.click(within(filters).getByRole("button", { name: "应用筛选" }));
      fireEvent.click(oldRule);
      fireEvent.click(within(edit).getByRole("button", { name: "保存" }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(api.writes).toHaveLength(0);
    expect(await screen.findByText(/未保存草稿/u)).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "编辑章节安排" })).toBeNull();
  });

  it("远端删除和项目切换清空旧选择且保留尚未保存的表单", async () => {
    const api = backend([rule(1)]);
    vi.stubGlobal("fetch", api.fetchMock);
    const { client, view } = mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "本地未保存" } });
    api.setRows([]);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(screen.queryByRole("form", { name: "编辑章节安排" })).toBeNull();
    });
    expect(screen.getByText(/本地未保存/u)).toBeInTheDocument();
    expect(api.writes).toHaveLength(0);
    view.rerender(
      createElement(
        QueryClientProvider,
        { client },
        createElement(WorkspaceProjectProvider, {
          project: project(OTHER),
          children: createElement(RulesWorkbench)
        })
      )
    );
    expect(await screen.findByRole("button", { name: "创建安排" })).toBeInTheDocument();
    expect(screen.queryByText(/本地未保存/u)).toBeNull();
  });

  it("列表刷新发现远端 revision 推进时阻止旧表单写入，明确加载仅修改本地状态", async () => {
    const api = backend([rule(1)]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "未保存" } });
    api.setRows([{ ...rule(1), revision: 2, detailed_outline: "远端新细纲" }]);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText(/还可以复制，暂时无法保存/u)).toBeInTheDocument();
    expect(
      within(screen.getByRole("form", { name: "编辑章节安排" })).getByRole("button", { name: "保存" })
    ).toBeDisabled();
    expect(api.writes).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "放弃我的修改并打开最新版本" }));
    expect(within(screen.getByRole("form", { name: "编辑章节安排" })).getByLabelText("本章细纲")).toHaveValue(
      "远端新细纲"
    );
    expect(api.writes).toHaveLength(0);
  });

  it("刷新已启动而界面尚未重绘时，不得从旧表单发出 PATCH", async () => {
    const api = backend([rule(1)]);
    let holdRead = false;
    let finishRead: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        if (holdRead && input.includes(`/projects/${PROJECT}/rules`) && (init?.method ?? "GET") === "GET")
          return new Promise<Response>((resolve) => {
            finishRead = resolve;
          });
        return api.fetchMock(input, init);
      })
    );
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "旧表单草稿" } });
    holdRead = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      fireEvent.click(within(edit).getByRole("button", { name: "保存" }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(finishRead).toBeDefined();
    const writesDuringRead = api.writes.length;
    await act(async () => {
      finishRead?.(success([{ ...rule(1), revision: 2, detailed_outline: "远端版本" }]));
      await Promise.resolve();
    });
    expect(writesDuringRead).toBe(0);
    expect(await screen.findByText(/还可以复制，暂时无法保存/u)).toBeInTheDocument();
    expect(api.writes).toHaveLength(0);
  });

  it.each(["权威重读", "手工替换"])(
    "%s 已更新缓存而界面尚未重绘时，不得使用旧 revision 保存",
    async (source) => {
      const api = backend([rule(1)]);
      vi.stubGlobal("fetch", api.fetchMock);
      const { client } = mount();
      fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
      const edit = screen.getByRole("form", { name: "编辑章节安排" });
      fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "旧表单草稿" } });
      const key = qk.rules(PROJECT);
      const previous = client.getQueryData<InfiniteData<RuleListPage, string | null>>(key);
      if (previous === undefined) throw new Error("缺少已读取的 Rule 页");
      const items = [{ ...rule(1), revision: 2, detailed_outline: "新缓存版本" }];
      api.setRows(items);
      const save = vi.fn(() => {
        expect(edit).toBeInTheDocument();
        fireEvent.click(within(edit).getByRole("button", { name: "保存" }));
      });
      const query = client.getQueryCache().find({ queryKey: key, exact: true });
      const stop = client.getQueryCache().subscribe((event) => {
        if (event.query === query && event.type === "updated" && event.action.type === "success") save();
      });
      try {
        await act(async () => {
          if (source === "权威重读") await client.refetchQueries({ queryKey: key, exact: true });
          else
            client.setQueryData(key, {
              ...previous,
              pages: previous.pages.map((page) => ({ ...page, items }))
            });
        });
        expect(save).toHaveBeenCalledOnce();
        expect(
          await screen.findByText(source === "权威重读" ? /还可以复制，暂时无法保存/u : "未能加载章节安排")
        ).toBeInTheDocument();
        expect(api.writes).toHaveLength(0);
      } finally {
        stop();
      }
    }
  );

  it("同 revision 的权威行发生内容漂移时保持 fail closed，不能加载后继续写", async () => {
    const api = backend([rule(1)]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "本地草稿" } });
    api.setRows([{ ...rule(1), detailed_outline: "同 revision 的异常数据" }]);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "放弃我的修改并打开最新版本" })).toBeNull();
    expect(
      within(screen.getByRole("form", { name: "编辑章节安排" })).getByRole("button", { name: "保存" })
    ).toBeDisabled();
    expect(api.writes).toHaveLength(0);
  });

  it("异常同 revision 数据恢复后，刷新保留草稿并恢复安全保存", async () => {
    const api = backend([rule(1)]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "保留的草稿" } });
    api.setRows([{ ...rule(1), detailed_outline: "同 revision 的异常数据" }]);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("这份安排暂时无法编辑，请重新加载。")).toBeInTheDocument();
    expect(
      within(screen.getByRole("form", { name: "编辑章节安排" })).getByRole("button", { name: "保存" })
    ).toBeDisabled();
    const previousReads = api.reads.length;
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(api.reads.length).toBeGreaterThan(previousReads);
      expect(screen.getByText("这份安排暂时无法编辑，请重新加载。")).toBeInTheDocument();
      expect(
        within(screen.getByRole("form", { name: "编辑章节安排" })).getByRole("button", { name: "保存" })
      ).toBeDisabled();
    });
    api.setRows([rule(1)]);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(screen.queryByText("这份安排暂时无法编辑，请重新加载。")).toBeNull();
      expect(
        within(screen.getByRole("form", { name: "编辑章节安排" })).getByRole("button", { name: "保存" })
      ).toBeEnabled();
    });
    const restored = screen.getByRole("form", { name: "编辑章节安排" });
    expect(within(restored).getByLabelText("本章细纲")).toHaveValue("保留的草稿");
    expect(within(restored).getByRole("button", { name: "保存" })).toBeEnabled();
    expect(api.writes).toHaveLength(0);
    fireEvent.click(within(restored).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(api.writes).toHaveLength(1);
    });
    expect(api.writes[0]?.body).toMatchObject({ revision: 1, detailed_outline: "保留的草稿" });
  });

  it("异常恢复后若 revision 已推进，仍要求用户明确加载并保留原草稿", async () => {
    const api = backend([rule(1)]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "本地草稿" } });
    api.setRows([{ ...rule(1), detailed_outline: "异常数据" }]);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("这份安排暂时无法编辑，请重新加载。")).toBeInTheDocument();
    api.setRows([{ ...rule(1), revision: 2, detailed_outline: "服务端新版本" }]);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText(/还可以复制，暂时无法保存/u)).toBeInTheDocument();
    const restored = screen.getByRole("form", { name: "编辑章节安排" });
    expect(within(restored).getByLabelText("本章细纲")).toHaveValue("本地草稿");
    expect(within(restored).getByRole("button", { name: "保存" })).toBeDisabled();
    expect(api.writes).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "放弃我的修改并打开最新版本" }));
    expect(within(screen.getByRole("form", { name: "编辑章节安排" })).getByLabelText("本章细纲")).toHaveValue(
      "服务端新版本"
    );
    expect(api.writes).toHaveLength(0);
  });

  it("409 明确加载后切换规则保留 current，手工重做才写新版本", async () => {
    const api = backend([rule(1), rule(2)]);
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const edit = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "我的修改" } });
    api.setRows([{ ...rule(1), revision: 2, detailed_outline: "云端版本" }, rule(2)]);
    fireEvent.click(within(edit).getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/我的修改/u, { selector: "pre" })).toBeInTheDocument();
    expect(within(dialog).getByText(/第 2 版/u)).toBeInTheDocument();
    const writes = api.writes.length;
    fireEvent.click(screen.getByRole("button", { name: "打开最新版本" }));
    expect(api.writes).toHaveLength(writes);
    fireEvent.click(screen.getByRole("button", { name: /第 2 章/u }));
    expect(screen.queryByText("有待确认的修改")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /第 1 章/u }));
    expect(within(screen.getByRole("form", { name: "编辑章节安排" })).getByLabelText("本章细纲")).toHaveValue(
      "云端版本"
    );
    expect(api.writes).toHaveLength(writes);
    fireEvent.change(screen.getByLabelText("本章细纲"), { target: { value: "手工重做" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(api.writes.map((write) => write.body["revision"])).toEqual([1, 2]);
    });
  });

  it.each(["409", "列表刷新"])("跨筛选保留通过%s手工加载的版本，即使当前列表已追上", async (source) => {
    const api = backend([rule(1), rule(2)]);
    vi.stubGlobal("fetch", api.fetchMock);
    const { client } = mount();
    const apply = (chapter: string): void => {
      const filters = within(openFilters(screen.getByRole("form", { name: "筛选章节安排" })));
      fireEvent.change(filters.getByLabelText("章节号"), { target: { value: chapter } });
      fireEvent.click(filters.getByRole("button", { name: "应用筛选" }));
    };
    await screen.findByRole("button", { name: /第 2 章/u });
    apply("1");
    await screen.findByRole("button", { name: /第 1 章/u });
    apply("");
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    fireEvent.change(screen.getByLabelText("本章细纲"), { target: { value: "旧草稿" } });
    api.setRows([{ ...rule(1), revision: 2, detailed_outline: "新基线" }, rule(2)]);
    if (source === "409") {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      fireEvent.click(await screen.findByRole("button", { name: "打开最新版本" }));
    }
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(
        client.getQueryData<InfiniteData<RuleListPage>>(qk.rules(PROJECT))?.pages[0]?.items[0]?.revision
      ).toBe(2);
    });
    if (source === "列表刷新")
      fireEvent.click(await screen.findByRole("button", { name: "放弃我的修改并打开最新版本" }));
    await screen.findByDisplayValue("新基线");
    fireEvent.click(screen.getByRole("button", { name: /第 2 章/u }));
    expect(screen.queryByText("有待确认的修改")).toBeNull();
    apply("1");
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    expect.soft(screen.getByLabelText("本章细纲")).toHaveValue("新基线");
    expect(api.writes).toHaveLength(source === "409" ? 1 : 0);
    fireEvent.change(screen.getByLabelText("本章细纲"), { target: { value: "手工重做" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(api.writes.map((write) => write.body["revision"])).toEqual(source === "409" ? [1, 2] : [2]);
    });
  });

  it.each([{ intents: [] }, { intents: [{ id: OTHER, kind: "suspense", summary: "另一条意图" }] }])(
    "清空或替换已有意图必须确认，取消后保留输入且零写入 %j",
    async ({ intents }) => {
      const sessions = vi.spyOn(ruleSessions, "createRuleSelectionSession");
      const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
      const api = backend([
        {
          ...rule(1),
          hook_design: {
            author_intents: [{ id: REQUEST, kind: "suspense", summary: "原意图" }]
          }
        }
      ]);
      vi.stubGlobal("fetch", api.fetchMock);
      mount();
      fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
      // 额外保留对旧版完整表单的保护，作者界面不再暴露原始对象。
      const result = sessions.mock.results[0];
      if (result?.type !== "return") throw new Error("缺少选择会话");
      const { patch, patchController } = result.value.getSnapshot();
      if (patch.kind !== "editing") throw new Error("表单不可编辑");
      const hook = JSON.stringify({ author_intents: intents });
      act(() => {
        patchController.setForm({ ...patch.form, hook_design: hook });
      });
      expect(screen.queryByLabelText(/JSON/u)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("移除 1 条"));
      expect(api.writes).toHaveLength(0);
      expect(patchController.getSnapshot()).toMatchObject({ form: { hook_design: hook } });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => {
        expect(api.writes).toHaveLength(1);
      });
      expect(api.writes[0]?.body).toEqual({ revision: 1, hook_design: { author_intents: intents } });
    }
  );

  it.each(["目标", "他人的修改"])("PATCH 未知后列表先推进，仍可只读核对 %s", async (title) => {
    const api = backend([rule(1)]);
    api.patchMode("unknown-same");
    vi.stubGlobal("fetch", api.fetchMock);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
    const form = screen.getByRole("form", { name: "编辑章节安排" });
    fireEvent.change(within(form).getByLabelText("本章细纲"), { target: { value: "目标" } });
    fireEvent.click(within(form).getByRole("button", { name: "保存" }));
    await within(form).findByRole("button", { name: "确认后再次保存" });
    api.setRows([{ ...rule(1), revision: 2, detailed_outline: title }]);
    const listRefresh = screen
      .getAllByRole("button", { name: "刷新" })
      .find((button) => !form.contains(button));
    if (!listRefresh) throw new Error("缺少列表刷新");
    fireEvent.click(listRefresh);
    const visibleForm = () => within(screen.getByRole("form", { name: "编辑章节安排" }));
    await waitFor(() => expect(visibleForm().getByRole("button", { name: "确认后再次保存" })).toBeDisabled());
    fireEvent.click(visibleForm().getByRole("button", { name: "刷新" }));
    if (title === "目标")
      await waitFor(() => {
        expect(screen.queryByText(/还不能确定这次修改是否已保存/u)).toBeNull();
      });
    else expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(api.writes.filter((w) => w.method === "PATCH")).toHaveLength(1);
  });

  it.each(["unknown-same", "unknown-target", "unknown-different"] as const)(
    "PATCH %s 只读对账，不自动重发",
    async (mode) => {
      const api = backend([rule(1)]);
      api.patchMode(mode);
      vi.stubGlobal("fetch", api.fetchMock);
      mount();
      fireEvent.click(await screen.findByRole("button", { name: /第 1 章/u }));
      const edit = screen.getByRole("form", { name: "编辑章节安排" });
      fireEvent.change(within(edit).getByLabelText("本章细纲"), { target: { value: "目标" } });
      fireEvent.click(within(edit).getByRole("button", { name: "保存" }));
      if (mode === "unknown-same")
        expect(await screen.findByText(/还不能确定这次修改是否已保存/u)).toBeInTheDocument();
      if (mode === "unknown-different") expect(await screen.findByRole("dialog")).toBeInTheDocument();
      if (mode === "unknown-target")
        await waitFor(() => {
          expect(api.getRows()[0]?.detailed_outline).toBe("目标");
          expect(
            within(screen.getByRole("form", { name: "编辑章节安排" })).getByLabelText("本章细纲")
          ).toHaveValue("目标");
        });
      expect(api.writes.filter((write) => write.method === "PATCH")).toHaveLength(1);
    }
  );
});
