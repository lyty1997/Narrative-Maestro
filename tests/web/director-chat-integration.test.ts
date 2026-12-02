// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实页面、查询缓存和 HTTP 传输验证 Director 视图卸载与原身份恢复。
 */

import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement, Fragment, StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { InspirationChat } from "../../apps/web/src/features/director/director-chat.tsx";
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
      const resume = await screen.findByRole("button", { name: "继续对账" });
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
  const list = screen.getByRole("list", { name: "按时间顺序排列的对话记录" });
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
