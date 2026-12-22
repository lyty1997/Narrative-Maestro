// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实页面、查询缓存和 HTTP 传输验证 Director 视图卸载与原身份恢复。
 */

import { QueryClientProvider, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement, Fragment, StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import type { DirectorHistoryPage } from "../../apps/web/src/features/director/api.ts";
import { InspirationChat } from "../../apps/web/src/features/director/director-chat.tsx";
import { DirectorHistory } from "../../apps/web/src/features/director/history.ts";
import type { DirectorTurnSnapshot } from "../../apps/web/src/features/director/turn-controller.ts";
import { WorkspaceProjectProvider } from "../../apps/web/src/features/workspace/project-context.tsx";
import { ProjectResourceSchema, type DirectorMessageResource } from "@narrative-maestro/shared";

function id(n: number): string {
  return `018f0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

const project = ProjectResourceSchema.parse({
  id: id(50),
  title: "航海",
  template_id: "xuanhuan",
  status: "INSPIRATION",
  guidance_level: "balanced",
  auto_advance: false,
  git_repo_ready: true,
  model_preferences: {},
  style_config: {},
  monthly_cost_limit_microunits: 30_000_000,
  currency: "CNY",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z"
});
const meta = { request_id: id(80), trace_id: id(90) };
const client = createAppQueryClient("browser");

function pathOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function app(currentClient: QueryClient = client, currentProject = project) {
  return createElement(
    StrictMode,
    null,
    createElement(
      QueryClientProvider,
      { client: currentClient },
      createElement(WorkspaceProjectProvider, {
        project: currentProject,
        children: createElement(InspirationChat, {})
      })
    )
  );
}

afterEach(async () => {
  cleanup();
  client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

it.each(["保留", "修改", "清空"] as const)(
  "卸载发送并%s草稿后，重挂载只按原 key 和正文继续",
  async (mode) => {
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
    });
    let resolveFirst!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const writes: { body: string; key: string | null; signal: AbortSignal | null | undefined }[] = [];
    const getPage = () =>
      Response.json({
        data: [],
        meta,
        page: { cursor: null, next_cursor: null, has_more: false, limit: 50 }
      });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = pathOf(input);
        if (path === "/api/auth/csrf")
          return Promise.resolve(Response.json({ data: { csrf_token: "token" }, meta }));
        if (init?.method !== "POST") return Promise.resolve(getPage());
        if (typeof init.body !== "string") throw new Error("请求正文不是 JSON 字符串");
        const body = init.body;
        writes.push({ body, key: new Headers(init.headers).get("Idempotency-Key"), signal: init.signal });
        if (writes.length === 1) return first;
        const parsed: unknown = JSON.parse(body);
        if (!parsed || typeof parsed !== "object") throw new Error("请求正文无效");
        const clientId: unknown = Reflect.get(parsed, "client_message_id");
        const content: unknown = Reflect.get(parsed, "content");
        if (typeof clientId !== "string" || typeof content !== "string") throw new Error("请求正文缺字段");
        const user = {
          id: clientId,
          client_message_id: clientId,
          role: "user",
          content,
          sequence: 1,
          task_id: id(10),
          reply_to_message_id: null,
          created_at: "2026-12-01T00:00:00Z"
        };
        const reply = {
          id: id(11),
          client_message_id: null,
          role: "director",
          content: "继续写",
          sequence: 2,
          task_id: id(10),
          reply_to_message_id: clientId,
          created_at: "2026-12-01T00:00:01Z"
        };
        return Promise.resolve(
          Response.json({
            data: { mode: "sync", user_message: user, assistant_message: reply, task_id: id(10) },
            meta
          })
        );
      })
    );

    const user = userEvent.setup();
    const view = render(app());
    try {
      await screen.findByText("故事从这里开始");
      await user.type(screen.getByRole("textbox", { name: "你的想法" }), "海边的故事");
      await user.click(screen.getByRole("button", { name: /发送消息/u }));
      await waitFor(() => {
        expect(writes).toHaveLength(1);
      });
      const input = screen.getByRole("textbox", { name: "你的想法" });
      if (mode === "修改") {
        await user.clear(input);
        await user.type(input, "后续草稿");
      } else if (mode === "清空") await user.click(screen.getByRole("button", { name: "清空草稿" }));
      view.unmount();
      await waitFor(() => {
        expect(writes[0]?.signal?.aborted).toBe(true);
      });

      render(app());
      const resume = await screen.findByRole("button", { name: "查看处理结果" });
      const restored = screen.getByRole("textbox", { name: "你的想法" });
      expect(restored).toHaveValue(mode === "保留" ? "海边的故事" : mode === "修改" ? "后续草稿" : "");
      await user.click(resume);
      await waitFor(() => {
        expect(writes).toHaveLength(2);
      });
      expect(writes[1]?.key).toBe(writes[0]?.key);
      expect(writes[1]?.body).toBe(writes[0]?.body);
      await screen.findByText("继续写");
      await waitFor(() => {
        expect(restored).toHaveValue(mode === "修改" ? "后续草稿" : "");
      });
    } finally {
      resolveFirst(Response.json({ data: {}, meta }));
    }
  }
);

it("冲突后页面可实际刷新历史而不解冻回合或清空草稿", async () => {
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
  });
  let reads = 0;
  let writes = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (pathOf(input) === "/api/auth/csrf")
        return Promise.resolve(Response.json({ data: { csrf_token: "token" }, meta }));
      if (init?.method === "POST") {
        writes++;
        const userMessage = {
          id: id(101),
          client_message_id: id(101),
          role: "user",
          content: "错误的身份",
          sequence: 1,
          task_id: id(103),
          reply_to_message_id: null,
          created_at: "2026-12-01T00:00:00Z"
        };
        const reply = {
          id: id(102),
          client_message_id: null,
          role: "director",
          content: "回复",
          sequence: 2,
          task_id: id(103),
          reply_to_message_id: id(101),
          created_at: "2026-12-01T00:00:01Z"
        };
        return Promise.resolve(
          Response.json({
            data: { mode: "sync", user_message: userMessage, assistant_message: reply, task_id: id(103) },
            meta
          })
        );
      }
      reads++;
      return Promise.resolve(
        Response.json({
          data: [],
          meta,
          page: { cursor: null, next_cursor: null, has_more: false, limit: 50 }
        })
      );
    })
  );
  const user = userEvent.setup();
  render(app());
  await screen.findByText("故事从这里开始");
  const input = screen.getByRole("textbox", { name: "你的想法" });
  await user.type(input, "需要保留的草稿");
  await user.click(screen.getByRole("button", { name: /发送消息/u }));
  await screen.findByText(/这条消息与对话记录不一致/u);
  const before = reads;
  await user.click(screen.getByRole("button", { name: "刷新对话记录" }));
  await waitFor(() => {
    expect(reads).toBe(before + 1);
  });
  expect(screen.getByText(/这条消息与对话记录不一致/u)).toBeInTheDocument();
  expect(input).toHaveValue("需要保留的草稿");
  expect(screen.getByRole("button", { name: /发送消息/u })).toBeDisabled();
  expect(writes).toBe(1);
});

it.each(["当前", "保留"] as const)(
  "%s未结算回合的消息对在分页缓存回收、重入时 GET 失败后仍可见",
  async (which) => {
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
    });
    const localClient = createAppQueryClient("browser");
    const defaults = localClient.getDefaultOptions();
    localClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, gcTime: 40 } });
    let reads = 0;
    let writes = 0;
    let failReads = false;
    const rows: DirectorMessageResource[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (pathOf(input) === "/api/auth/csrf")
          return Promise.resolve(Response.json({ data: { csrf_token: "token" }, meta }));
        if (init?.method === "POST") {
          writes++;
          if (typeof init.body !== "string") throw new Error("缺少正文");
          const body: unknown = JSON.parse(init.body);
          if (!body || typeof body !== "object") throw new Error("正文无效");
          const clientId: unknown = Reflect.get(body, "client_message_id");
          const content: unknown = Reflect.get(body, "content");
          if (typeof clientId !== "string" || typeof content !== "string") throw new Error("正文缺字段");
          const sequence = rows.length + 1;
          const taskId = id(10 + sequence);
          const userMessage: DirectorMessageResource = {
            id: clientId,
            client_message_id: clientId,
            role: "user",
            content,
            sequence,
            task_id: taskId,
            reply_to_message_id: null,
            created_at: "2026-12-01T00:00:00Z"
          };
          const reply: DirectorMessageResource = {
            id: id(20 + sequence),
            client_message_id: null,
            role: "director",
            content: writes === 1 ? "稍后恢复的回复" : "第二轮的回复",
            sequence: sequence + 1,
            task_id: taskId,
            reply_to_message_id: clientId,
            created_at: "2026-12-01T00:00:01Z"
          };
          rows.push(userMessage, reply);
          return writes === 1
            ? Promise.reject(new TypeError("响应丢失"))
            : Promise.resolve(
                Response.json({
                  data: {
                    mode: "sync",
                    user_message: userMessage,
                    assistant_message: reply,
                    task_id: taskId
                  },
                  meta
                })
              );
        }
        reads++;
        if (failReads)
          return Promise.resolve(
            Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
          );
        return Promise.resolve(
          Response.json({
            data: [...rows].reverse(),
            meta,
            page: { cursor: null, next_cursor: null, has_more: false, limit: 50 }
          })
        );
      })
    );
    const user = userEvent.setup();
    const first = render(app(localClient));
    try {
      await screen.findByText("故事从这里开始");
      await user.type(screen.getByRole("textbox", { name: "你的想法" }), "保留的提问");
      await user.click(screen.getByRole("button", { name: /发送消息/u }));
      await screen.findByText("稍后恢复的回复");
      await waitFor(() => {
        expect(reads).toBeGreaterThanOrEqual(2);
      });
      if (which === "保留") {
        const input = screen.getByRole("textbox", { name: "你的想法" });
        await user.clear(input);
        await user.type(input, "第二轮提问");
        const start = await screen.findByRole("button", { name: "作为新一轮发送" });
        await waitFor(() => expect(start).toBeEnabled());
        await user.click(start);
        await screen.findByText("第二轮的回复");
        await waitFor(() => expect(input).toHaveValue(""));
      }
      first.unmount();
      const handoff = localClient.getQueryData<DirectorTurnSnapshot>(qk.directorPendingTurn(project.id));
      const original = which === "当前" ? handoff?.turn : handoff?.retainedTurns[0]?.turn;
      expect(original?.view.kind).toBe("paired");
      expect(original?.settlement).toBeNull();
      await waitFor(() => {
        expect(localClient.getQueryData(qk.directorMessages(project.id))).toBeUndefined();
      });
      await waitFor(() => {
        expect(localClient.getQueryData(qk.directorMessageEvidence(project.id))).toBeUndefined();
      });
      failReads = true;
      render(app(localClient));
      await screen.findByText("对话记录加载失败");
      const list = screen.getByRole("list", { name: "对话记录（按时间排序）" });
      await waitFor(() => expect(within(list).getByText("保留的提问")).toBeInTheDocument());
      expect(within(list).getByText("稍后恢复的回复")).toBeInTheDocument();
      if (which === "保留") {
        expect(within(list).getByText("第二轮提问")).toBeInTheDocument();
        expect(within(list).getByText("第二轮的回复")).toBeInTheDocument();
      }
      expect(writes).toBe(which === "当前" ? 1 : 2);
    } finally {
      first.unmount();
      cleanup();
      localClient.clear();
    }
  }
);

it("未提交的输入在同项目视图交接后保留，用户清空后不会重新出现", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json({
          data: [],
          meta,
          page: { cursor: null, next_cursor: null, has_more: false, limit: 50 }
        })
      )
    )
  );
  const user = userEvent.setup();
  const first = render(app());
  await screen.findByText("故事从这里开始");
  await user.type(screen.getByRole("textbox", { name: "你的想法" }), "还没有发送的想法");
  expect(client.getQueryCache().find({ queryKey: qk.directorInput(project.id), exact: true })?.gcTime).toBe(
    Number.POSITIVE_INFINITY
  );
  first.unmount();
  const second = render(app());
  const restored = await screen.findByRole("textbox", { name: "你的想法" });
  expect(restored).toHaveValue("还没有发送的想法");
  await user.click(screen.getByRole("button", { name: "清空草稿" }));
  second.unmount();
  render(app());
  expect(await screen.findByRole("textbox", { name: "你的想法" })).toHaveValue("");
});

it("同项目并存视图共享草稿与主动清空", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json({
          data: [],
          meta,
          page: { cursor: null, next_cursor: null, has_more: false, limit: 50 }
        })
      )
    )
  );
  render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(WorkspaceProjectProvider, {
        project,
        children: createElement(
          Fragment,
          null,
          createElement(InspirationChat, {}),
          createElement(InspirationChat, {})
        )
      })
    )
  );
  const user = userEvent.setup();
  const [first, second] = await screen.findAllByRole("textbox", { name: "你的想法" });
  if (!first || !second) throw new Error("并存视图缺少输入框");
  await user.type(first, "共享输入");
  expect(second).toHaveValue("共享输入");
  const secondClear = screen.getAllByRole("button", { name: "清空草稿" })[1];
  if (!secondClear) throw new Error("第二个视图缺少清空按钮");
  await user.click(secondClear);
  expect(first).toHaveValue("");
  expect(second).toHaveValue("");
});

it("草稿按项目隔离，session 轮换后旧内容不能进入新客户端", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json({
          data: [],
          meta,
          page: { cursor: null, next_cursor: null, has_more: false, limit: 50 }
        })
      )
    )
  );
  const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
  const oldClient = owner.getSnapshot().client;
  const otherProject = { ...project, id: id(51) };
  const user = userEvent.setup();
  const view = render(app(oldClient));
  let nextClient: QueryClient | undefined;
  try {
    await screen.findByText("故事从这里开始");
    await user.type(screen.getByRole("textbox", { name: "你的想法" }), "项目 A 私有草稿");
    view.rerender(app(oldClient, otherProject));
    expect(screen.getByRole("textbox", { name: "你的想法" })).toHaveValue("");
    view.rerender(app(oldClient));
    expect(screen.getByRole("textbox", { name: "你的想法" })).toHaveValue("项目 A 私有草稿");
    act(() => {
      nextClient = owner.rotateSession().client;
    });
    if (!nextClient) throw new Error("session 未轮换");
    view.rerender(app(nextClient));
    expect(screen.getByRole("textbox", { name: "你的想法" })).toHaveValue("");
    expect(oldClient.getQueryData(qk.directorInput(project.id))).toBeUndefined();
    expect(nextClient.getQueryData(qk.directorInput(project.id))).toBeUndefined();
  } finally {
    view.unmount();
    nextClient?.clear();
    oldClient.clear();
  }
});

it("空历史中连续发送两轮后读取旧页，页面仍按服务端 sequence 展示且没有重复行", async () => {
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
  });
  const stored: DirectorMessageResource[] = [];
  const writeKeys: (string | null)[] = [];
  const seenModes: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (path === "/api/auth/csrf")
        return Promise.resolve(Response.json({ data: { csrf_token: "token" }, meta }));
      if (init?.method !== "POST") {
        const older = path.includes("cursor=older");
        const rows = older ? stored.slice(0, -2).reverse() : stored.slice(-2).reverse();
        const next = !older && stored.length > 2 ? "older" : null;
        return Promise.resolve(
          Response.json({
            data: rows,
            meta,
            page: { cursor: older ? "older" : null, next_cursor: next, has_more: next !== null, limit: 50 }
          })
        );
      }
      if (typeof init.body !== "string") throw new Error("请求正文不是 JSON 字符串");
      const payload: unknown = JSON.parse(init.body);
      if (!payload || typeof payload !== "object") throw new Error("请求正文无效");
      const clientId: unknown = Reflect.get(payload, "client_message_id");
      const content: unknown = Reflect.get(payload, "content");
      seenModes.push(Reflect.get(payload, "response_mode"));
      if (typeof clientId !== "string" || typeof content !== "string") throw new Error("请求正文缺字段");
      writeKeys.push(new Headers(init.headers).get("Idempotency-Key"));
      const sequence = stored.length + 1;
      const taskId = id(100 + sequence);
      const user: DirectorMessageResource = {
        id: clientId,
        client_message_id: clientId,
        role: "user",
        content,
        sequence,
        task_id: taskId,
        reply_to_message_id: null,
        created_at: "2026-12-01T00:00:00Z"
      };
      const reply: DirectorMessageResource = {
        id: id(200 + sequence),
        client_message_id: null,
        role: "director",
        content: `回应${content}`,
        sequence: sequence + 1,
        task_id: taskId,
        reply_to_message_id: clientId,
        created_at: "2026-12-01T00:00:01Z"
      };
      stored.push(user, reply);
      return Promise.resolve(
        Response.json({
          data: { mode: "sync", user_message: user, assistant_message: reply, task_id: taskId },
          meta
        })
      );
    })
  );
  const user = userEvent.setup();
  render(app());
  await screen.findByText("故事从这里开始");
  const input = screen.getByRole("textbox", { name: "你的想法" });
  await user.type(input, "第一轮");
  await user.click(screen.getByRole("button", { name: /发送消息/u }));
  await screen.findByText("回应第一轮");
  await waitFor(() => expect(input).toHaveValue(""));
  await user.type(input, "第二轮");
  await waitFor(() => expect(screen.getByRole("button", { name: /发送消息/u })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: /发送消息/u }));
  await screen.findByText("回应第二轮");
  await user.click(await screen.findByRole("button", { name: "加载更早消息" }));
  const list = screen.getByRole("list", { name: "对话记录（按时间排序）" });
  await waitFor(() => {
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
  });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((row) => row.textContent)
  ).toEqual([
    expect.stringContaining("第一轮"),
    expect.stringContaining("回应第一轮"),
    expect.stringContaining("第二轮"),
    expect.stringContaining("回应第二轮")
  ]);
  expect(new Set(writeKeys).size).toBe(2);
  expect(seenModes).toEqual(["sync", "sync"]);
});

it("跨页历史、两轮发送及响应丢失后按原身份对账，最终每条权威消息只出现一次", async () => {
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
  });
  function pair(number: number, content: string, sequence: number, userId = id(300 + number)) {
    const taskId = id(400 + number);
    const user: DirectorMessageResource = {
      id: userId,
      client_message_id: userId,
      role: "user",
      content,
      sequence,
      task_id: taskId,
      reply_to_message_id: null,
      created_at: "2026-12-01T00:00:00Z"
    };
    const reply: DirectorMessageResource = {
      id: id(500 + number),
      client_message_id: null,
      role: "director",
      content: `回应${content}`,
      sequence: sequence + 1,
      task_id: taskId,
      reply_to_message_id: userId,
      created_at: "2026-12-01T00:00:01Z"
    };
    return { user, reply, taskId };
  }

  const older = pair(1, "旧航线", 1);
  const recent = pair(2, "旧风暴", 3);
  const stored = [older.user, older.reply, recent.user, recent.reply];
  const completed = new Map<string, ReturnType<typeof pair>>();
  const requests: {
    kind: "GET" | "POST";
    path: string;
    cursor?: string | null;
    key?: string;
    body?: string;
    trace?: string | null;
  }[] = [];
  let aborted = false;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      if (path === "/api/auth/csrf")
        return Promise.resolve(Response.json({ data: { csrf_token: "token" }, meta }));
      const url = new URL(path, "http://localhost");
      const headers = new Headers(init?.headers);
      if (init?.method !== "POST") {
        const cursor = url.searchParams.get("cursor");
        requests.push({ kind: "GET", path: url.pathname, cursor, trace: headers.get("X-Trace-Id") });
        const before = cursor === null ? Infinity : Number(cursor.slice("before-".length));
        const eligible = stored
          .filter((message) => message.sequence < before)
          .toSorted((a, b) => b.sequence - a.sequence);
        const rows = eligible.slice(0, 3);
        const last = rows.at(-1);
        const next = eligible.length > rows.length && last ? `before-${last.sequence}` : null;
        return Promise.resolve(
          Response.json({
            data: rows,
            meta,
            page: { cursor, next_cursor: next, has_more: next !== null, limit: 50 }
          })
        );
      }
      const key = headers.get("Idempotency-Key");
      if (!key || typeof init.body !== "string") throw new Error("发送缺少身份或正文");
      requests.push({
        kind: "POST",
        path: url.pathname,
        key,
        body: init.body,
        trace: headers.get("X-Trace-Id")
      });
      let result = completed.get(key);
      if (!result) {
        const payload: unknown = JSON.parse(init.body);
        if (!payload || typeof payload !== "object") throw new Error("请求正文无效");
        const clientId: unknown = Reflect.get(payload, "client_message_id");
        const content: unknown = Reflect.get(payload, "content");
        if (typeof clientId !== "string" || typeof content !== "string") throw new Error("请求正文缺字段");
        result = pair(completed.size + 3, content, stored.length + 1, clientId);
        completed.set(key, result);
        stored.push(result.user, result.reply);
        if (completed.size === 2) {
          const signal = init.signal;
          if (!signal) throw new Error("发送缺少取消信号");
          // 服务端已提交消息但响应仍在途；停止等待只取消本地接收。
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                reject(new DOMException("停止等待", "AbortError"));
              },
              { once: true }
            );
          });
        }
      }
      return Promise.resolve(
        Response.json({
          data: {
            mode: "sync",
            user_message: result.user,
            assistant_message: result.reply,
            task_id: result.taskId
          },
          meta
        })
      );
    })
  );

  const user = userEvent.setup();
  render(app());
  const list = screen.getByRole("list", { name: "对话记录（按时间排序）" });
  const olderReplyRow = (await within(list).findByText("正在等待原问题显示")).closest("li");
  if (!olderReplyRow) throw new Error("缺少旧回复行");
  expect(olderReplyRow).toHaveAttribute("data-message-id", older.reply.id);
  expect(within(list).queryByText(older.user.content)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "加载更早消息" }));
  const olderUserRow = (await within(list).findByText(older.user.content)).closest("li");
  if (!olderUserRow) throw new Error("缺少旧提问行");
  expect(olderUserRow).toHaveAttribute("data-message-id", older.user.id);
  await waitFor(() => {
    expect(within(olderReplyRow).queryByText("正在等待原问题显示")).not.toBeInTheDocument();
    expect(within(olderUserRow).queryByText("已送达 · 回复尚未确认")).not.toBeInTheDocument();
  });
  const cachedHistory = client.getQueryData<InfiniteData<DirectorHistoryPage, string | null>>(
    qk.directorMessages(project.id)
  );
  if (!cachedHistory) throw new Error("缺少分页历史缓存");
  expect(new DirectorHistory(cachedHistory).replyTarget(older.reply.id)).toEqual({
    kind: "paired",
    user: older.user
  });
  const input = screen.getByRole("textbox", { name: "你的想法" });
  await user.type(input, "新航线");
  await user.click(screen.getByRole("button", { name: /发送消息/u }));
  await screen.findByText("回应新航线");
  await waitFor(() => expect(input).toHaveValue(""));
  await user.type(input, "航标消失");
  await waitFor(() => expect(screen.getByRole("button", { name: /发送消息/u })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: /发送消息/u }));
  await user.click(await screen.findByRole("button", { name: "停止等待" }));
  await waitFor(() => {
    expect(aborted).toBe(true);
  });
  await screen.findByText("回应航标消失");
  const original = requests.filter((request) => request.kind === "POST")[1];
  if (!original) throw new Error("缺少原请求");
  expect(original.trace).toEqual(expect.any(String));
  expect(original.trace).not.toBe("");
  const historyPath = `/api/v1/projects/${project.id}/director/messages`;
  const isOriginalHistoryRead = (request: (typeof requests)[number]) =>
    request.kind === "GET" &&
    request.path === historyPath &&
    request.cursor === null &&
    request.trace === original.trace;
  const resume = await screen.findByRole("button", { name: "查看处理结果" });
  await waitFor(() => expect(resume).toBeEnabled());
  expect(requests.slice(requests.indexOf(original) + 1).some(isOriginalHistoryRead)).toBe(true);
  const resumeRequestIndex = requests.length;
  await user.click(resume);
  await waitFor(() => {
    expect(requests.filter((request) => request.kind === "POST")).toHaveLength(3);
  });
  await waitFor(() => expect(screen.queryByRole("button", { name: "查看处理结果" })).not.toBeInTheDocument());
  const loadMore = screen.queryByRole("button", { name: "加载更早消息" });
  if (loadMore) await user.click(loadMore);
  await waitFor(() => {
    expect(within(list).getAllByRole("listitem")).toHaveLength(8);
  });
  const rendered = within(list).getAllByRole("listitem");
  expect(rendered.map((row) => row.getAttribute("data-message-id"))).toEqual(stored.map((row) => row.id));
  expect(new Set(rendered.map((row) => row.getAttribute("data-message-id"))).size).toBe(8);

  const posts = requests.filter((request) => request.kind === "POST");
  const repeated = posts[2];
  if (!repeated) throw new Error("缺少重放请求");
  expect(posts[0]?.key).not.toBe(original.key);
  expect(repeated).toEqual(original);
  expect(original.path).toBe(historyPath);
  expect(JSON.parse(original.body ?? "null")).toMatchObject({
    client_message_id: stored[6]?.id,
    content: "航标消失",
    response_mode: "sync"
  });
  const replay = requests.indexOf(repeated);
  expect(replay).toBeGreaterThanOrEqual(resumeRequestIndex);
  expect(requests.slice(resumeRequestIndex, replay).some(isOriginalHistoryRead)).toBe(true);
  expect(completed.size).toBe(2);
});
