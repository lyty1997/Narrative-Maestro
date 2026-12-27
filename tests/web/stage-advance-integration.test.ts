// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以实际工作台、对话、传输和受控服务端验收显式阶段决策。
 */

import {
  DirectorMessageCreateRequestSchema,
  ProjectResourceSchema,
  StageAdvanceRequestSchema,
  type DirectorMessageResource
} from "@narrative-maestro/shared";
import { QueryClientProvider, QueryObserver, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { projectReconciliationConstraintError } from "../../apps/web/src/api/project-reconciliation.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import {
  StageAdvanceWorkspace,
  InspirationWorkspace
} from "../../apps/web/src/features/director/stage-advance-view.tsx";
import { WorkspaceShell } from "../../apps/web/src/features/workspace/workspace-shell.tsx";

const navigation = vi.hoisted(() => ({ push: vi.fn(), pathname: "" }));
vi.mock("../../apps/web/src/api/navigation.ts", () => ({
  useAppPathname: () => navigation.pathname,
  useAppRouter: () => navigation
}));
vi.mock("../../apps/web/src/features/auth/components.tsx", () => ({ LogoutButton: () => null }));

function id(n: number): string {
  return `018f0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}
const projectId = id(50);
const meta = { request_id: id(80), trace_id: id(90) };
const baseProject = ProjectResourceSchema.parse({
  id: projectId,
  title: "航海",
  template_id: "xuanhuan",
  status: "INSPIRATION",
  guidance_level: "balanced",
  auto_advance: true,
  git_repo_ready: true,
  model_preferences: {},
  style_config: {},
  monthly_cost_limit_microunits: 30_000_000,
  currency: "CNY",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z"
});
const user: DirectorMessageResource = {
  id: id(1),
  client_message_id: id(1),
  role: "user",
  content: "一次真正的提问",
  sequence: 1,
  task_id: id(3),
  reply_to_message_id: null,
  created_at: "2026-12-01T00:00:00Z"
};
const reply: DirectorMessageResource = {
  id: id(2),
  client_message_id: null,
  role: "director",
  content: "建议进入大纲阶段",
  sequence: 2,
  task_id: id(3),
  reply_to_message_id: id(1),
  created_at: "2026-12-01T00:00:01Z"
};
const pendingUser: DirectorMessageResource = {
  ...user,
  id: id(4),
  client_message_id: id(4),
  task_id: id(5),
  sequence: 3,
  content: "另一轮仍在运行"
};

interface Write {
  readonly key: string | null;
  readonly trace: string | null;
  readonly body: string;
  readonly signal: AbortSignal | null | undefined;
}

function server(
  options: Readonly<{
    messages?: readonly DirectorMessageResource[];
    first?:
      | "lost_before_commit"
      | "lost_after_commit"
      | "hold"
      | "invalid_transition"
      | "turn_in_progress"
      | "bad_response";
    rejection?: "project.minimum_structure_missing" | "auth.csrf_invalid";
    holdDirector?: boolean;
    projectReadAfterPost?: "hold" | "stale";
  }> = {}
) {
  let stage: "INSPIRATION" | "OUTLINE" = "INSPIRATION";
  let events = 0;
  let resolveHeld: ((response: Response) => void) | undefined;
  const writes: Write[] = [];
  const requests: string[] = [];
  const projectReadSignals: AbortSignal[] = [];
  let projectReadMode = options.projectReadAfterPost;
  const getProject = () => ({ ...baseProject, status: stage });
  const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (path === "/api/auth/csrf")
      return Promise.resolve(Response.json({ data: { csrf_token: "token" }, meta }));
    if (path.endsWith("/director/messages") && init?.method === "POST" && options.holdDirector) {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("stopped", "AbortError"));
          },
          { once: true }
        );
      });
    }
    if (path.includes("/director/messages?")) {
      const messages = options.messages ?? [reply, user];
      return Promise.resolve(
        Response.json({
          data: path.includes("include_source=true")
            ? {
                conversation_revision: messages[0]?.sequence ?? 0,
                messages: messages.map((row) => ({ ...row, source: "platform", executor: null }))
              }
            : messages,
          meta,
          page: { cursor: null, next_cursor: null, has_more: false, limit: 50 }
        })
      );
    }
    if (path === `/api/v1/projects/${projectId}` && init?.method === "GET") {
      requests.push("GET");
      if (writes.length > 0 && projectReadMode === "hold") {
        if (init.signal) projectReadSignals.push(init.signal);
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("stopped", "AbortError"));
            },
            {
              once: true
            }
          );
        });
      }
      if (writes.length > 0 && projectReadMode === "stale")
        return Promise.resolve(Response.json({ data: { ...getProject(), status: "INSPIRATION" }, meta }));
      return Promise.resolve(Response.json({ data: getProject(), meta }));
    }
    if (path === `/api/v1/projects/${projectId}/stages/advance` && init?.method === "POST") {
      if (typeof init.body !== "string") throw new Error("缺少阶段决策正文");
      const headers = new Headers(init.headers);
      writes.push({
        key: headers.get("Idempotency-Key"),
        trace: headers.get("X-Trace-Id"),
        body: init.body,
        signal: init.signal
      });
      requests.push("POST");
      if (options.rejection) {
        return Promise.resolve(
          Response.json(
            { error_code: options.rejection, params: {}, ...meta },
            { status: options.rejection === "auth.csrf_invalid" ? 403 : 422 }
          )
        );
      }
      if (writes.length === 1 && options.first === "hold") {
        return new Promise((resolve, reject) => {
          resolveHeld = resolve;
          init.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("stopped", "AbortError"));
            },
            { once: true }
          );
        });
      }
      if (writes.length === 1 && options.first === "invalid_transition") {
        stage = "OUTLINE";
        return Promise.resolve(
          Response.json({ error_code: "project.invalid_transition", params: {}, ...meta }, { status: 409 })
        );
      }
      if (writes.length === 1 && options.first === "turn_in_progress") {
        return Promise.resolve(
          Response.json({ error_code: "director.turn_in_progress", params: {}, ...meta }, { status: 409 })
        );
      }
      if (writes.length === 1 && options.first === "bad_response") {
        return Promise.resolve(
          Response.json({ data: { ...getProject(), id: id(999), status: "OUTLINE" }, meta })
        );
      }
      if (writes.length === 1 && options.first === "lost_before_commit")
        return Promise.reject(new TypeError("response lost"));
      if (stage === "INSPIRATION") {
        stage = "OUTLINE";
        events++;
      }
      if (writes.length === 1 && options.first === "lost_after_commit")
        return Promise.reject(new TypeError("response lost"));
      return Promise.resolve(Response.json({ data: getProject(), meta }));
    }
    throw new Error(`意外请求：${path} ${init?.method ?? "GET"}`);
  });
  vi.stubGlobal("fetch", fetcher);
  return {
    writes,
    requests,
    projectReadSignals,
    setProjectReadMode: (mode: "hold" | "stale" | undefined) => {
      projectReadMode = mode;
    },
    eventCount: () => events,
    finishHeld: () => resolveHeld?.(Response.json({ data: getProject(), meta }))
  };
}

const clients: QueryClient[] = [];
function app(client = createAppQueryClient("browser")) {
  clients.push(client);
  navigation.pathname = `/projects/${projectId}/inspiration`;
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
  });
  return createElement(
    StrictMode,
    null,
    createElement(
      QueryClientProvider,
      { client },
      createElement(StageAdvanceWorkspace, {
        projectId,
        children: createElement(WorkspaceShell, { projectId, children: createElement(InspirationWorkspace) })
      })
    )
  );
}

afterEach(async () => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  navigation.push.mockReset();
  window.localStorage.clear();
});

it("空历史完成一次对话后，只有显式点击才推进一次阶段", async () => {
  const messages: DirectorMessageResource[] = [];
  const backend = server({ messages });
  const originalFetch = fetch;
  const turns: { readonly key: string | null; readonly clientId: string }[] = [];
  let finishTurn: (() => void) | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!path.endsWith("/director/messages") || init?.method !== "POST") return originalFetch(input, init);
      if (typeof init.body !== "string") throw new Error("缺少 Director 请求正文");
      const body = DirectorMessageCreateRequestSchema.parse(JSON.parse(init.body) as unknown);
      turns.push({ key: new Headers(init.headers).get("Idempotency-Key"), clientId: body.client_message_id });
      const sent: DirectorMessageResource = {
        ...user,
        id: body.client_message_id,
        client_message_id: body.client_message_id,
        content: body.content
      };
      const answered: DirectorMessageResource = { ...reply, reply_to_message_id: sent.id };
      return new Promise((resolve) => {
        finishTurn = () => {
          messages.push(answered, sent);
          resolve(
            Response.json({
              data: { mode: "sync", user_message: sent, assistant_message: answered, task_id: sent.task_id },
              meta
            })
          );
        };
      });
    })
  );

  render(app());
  const advance = await screen.findByRole("button", { name: "进入大纲阶段" });
  await screen.findByText("故事从这里开始");
  const slot = document.querySelector('[data-director-stage-slot="true"]');
  await waitFor(() => {
    expect(slot).toHaveAttribute("data-main-turn-pending", "false");
  });
  expect(slot).toHaveAttribute("data-has-successful-pair", "false");
  expect(advance).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox", { name: "你的想法" }), {
    target: { value: "一艘驶向远方的船" }
  });
  fireEvent.click(screen.getByRole("button", { name: /发送消息/u }));
  await waitFor(() => {
    expect(turns).toHaveLength(1);
  });
  expect(turns[0]?.key).toMatch(/^director\.message\.create:/u);
  await waitFor(() => {
    expect(slot).toHaveAttribute("data-main-turn-pending", "true");
  });
  expect(advance).toBeDisabled();
  expect(backend.writes).toHaveLength(0);

  const releaseTurn = finishTurn;
  if (!releaseTurn) throw new Error("Director 请求未启动");
  act(() => {
    releaseTurn();
  });
  await screen.findByText("建议进入大纲阶段");
  await waitFor(() => {
    expect(advance).toBeEnabled();
  });
  expect(slot).toHaveAttribute("data-has-successful-pair", "true");
  expect(slot).toHaveAttribute("data-main-turn-pending", "false");
  const list = screen.getByRole("list", { name: "对话记录（按时间排序）" });
  const rows = within(list).getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent("一艘驶向远方的船");
  expect(rows[0]).toHaveAttribute("data-message-id", turns[0]?.clientId);
  expect(rows[0]).not.toHaveTextContent("回复尚未确认");
  expect(rows[1]).toHaveTextContent("建议进入大纲阶段");
  expect(rows[1]).toHaveAttribute("data-message-id", reply.id);
  expect(rows[1]).not.toHaveTextContent("正在等待原问题显示");
  expect(messages).toMatchObject([
    { role: "director", reply_to_message_id: turns[0]?.clientId, task_id: messages[1]?.task_id },
    { role: "user", id: turns[0]?.clientId }
  ]);
  expect(backend.writes).toHaveLength(0);
  act(() => {
    fireEvent.click(advance);
    fireEvent.click(advance);
  });
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(turns).toHaveLength(1);
  expect(backend.writes).toHaveLength(1);
  expect(backend.eventCount()).toBe(1);
});

it("真实页面只由一次点击推进；对话文本与 auto_advance 不产生写请求", async () => {
  const backend = server();
  render(app());
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  expect(screen.getByText("建议进入大纲阶段")).toBeInTheDocument();
  expect(backend.writes).toHaveLength(0);
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(backend.writes).toHaveLength(1);
  expect(backend.eventCount()).toBe(1);
  expect(backend.writes[0]?.key).toMatch(/^project\.stage\.advance:/u);
  const submitted = StageAdvanceRequestSchema.parse(JSON.parse(backend.writes[0]?.body ?? "null") as unknown);
  expect(submitted.from_status).toBe("INSPIRATION");
  expect(submitted.to_status).toBe("OUTLINE");
  expect(submitted.user_decision_id).toMatch(/^[0-9a-f-]+$/u);
  expect(backend.requests.slice(backend.requests.indexOf("POST") + 1)).toContain("GET");
});

it.each(["success", "lost_after_commit"] as const)("%s 确定目标已达成后失效已有作品列表", async (outcome) => {
  server(outcome === "success" ? {} : { first: outcome });
  const client = createAppQueryClient("browser");
  client.setQueryData(qk.projects(), { pages: [{ data: [baseProject] }], pageParams: [null] });
  render(app(client));
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(client.getQueryState(qk.projects())?.isInvalidated).toBe(true);
});

it("推进后已挂载的项目列表主动重读并更新阶段", async () => {
  server();
  const client = createAppQueryClient("browser");
  client.setQueryData(qk.projects(), { status: "INSPIRATION" });
  const readList = vi.fn(() => Promise.resolve({ status: "OUTLINE" }));
  const observer = new QueryObserver(client, {
    queryKey: qk.projects(),
    queryFn: readList,
    staleTime: Infinity
  });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    render(app(client));
    const button = await screen.findByRole("button", { name: "进入大纲阶段" });
    await waitFor(() => {
      expect(button).toBeEnabled();
    });
    fireEvent.click(button);
    await waitFor(() => {
      expect(client.getQueryData(qk.projects())).toEqual({ status: "OUTLINE" });
    });
    expect(readList).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
  }
});

it("已确认推进后的旧阶段读取不能重新开放灵感阶段；随后新读可以恢复", async () => {
  const backend = server({ projectReadAfterPost: "stale" });
  const client = createAppQueryClient("browser");
  const view = render(app(client));
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => {
    expect(backend.requests.filter((request) => request === "GET").length).toBeGreaterThan(1);
  });
  await waitFor(() => expect(screen.getByText("暂时无法打开作品")).toBeInTheDocument());
  expect(screen.queryByRole("button", { name: /发送消息/u })).not.toBeInTheDocument();
  expect(navigation.push).not.toHaveBeenCalled();
  expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
  const oldReads = backend.requests.length;
  fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
  await waitFor(() => {
    expect(backend.requests.length).toBeGreaterThan(oldReads);
  });
  await waitFor(() => expect(screen.getByText("暂时无法打开作品")).toBeInTheDocument());
  expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
  expect(navigation.push).not.toHaveBeenCalled();
  view.unmount();
  // 模拟离开页面后本地标志被缓存回收，已确认的写入证据仍属于当前 session。
  client.removeQueries({ queryKey: qk.projectReconciliation(projectId), exact: true });
  render(app(client));
  await waitFor(() => expect(screen.getByText("暂时无法打开作品")).toBeInTheDocument());
  expect(screen.queryByRole("button", { name: /发送消息/u })).not.toBeInTheDocument();
  expect(projectReconciliationConstraintError(client, projectId)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
  await waitFor(() => {
    expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
  });
  expect(navigation.push).not.toHaveBeenCalled();
  backend.setProjectReadMode(undefined);
  fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(projectReconciliationConstraintError(client, projectId)).toBeNull();
});

it("权威项目读取挂起时，工作台替换内容后仍能停止该读取", async () => {
  const backend = server({ projectReadAfterPost: "hold" });
  render(app());
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => {
    expect(backend.projectReadSignals.length).toBeGreaterThan(0);
  });
  expect(screen.getByText("正在查看创作进度…")).toBeInTheDocument();
  expect(screen.getByText("暂时无法打开作品")).not.toBeVisible();
  const stop = screen.getByRole("button", { name: "停止等待" });
  const readsBeforeStop = backend.requests.filter((request) => request === "GET").length;
  fireEvent.click(stop);
  await waitFor(() => {
    expect(backend.projectReadSignals[0]?.aborted).toBe(true);
  });
  const retry = await screen.findByRole("button", { name: "重新确认阶段" });
  expect(backend.requests.filter((request) => request === "GET")).toHaveLength(readsBeforeStop);
  expect(backend.writes).toHaveLength(1);
  backend.setProjectReadMode(undefined);
  fireEvent.click(retry);
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(backend.writes).toHaveLength(1);
});

it.each([
  { label: "空历史", messages: [] },
  { label: "只有用户消息", messages: [user] },
  { label: "最新一轮未配对", messages: [pendingUser, reply, user] }
])("$label 不允许启动阶段决策", async ({ messages }) => {
  const backend = server({ messages });
  render(app());
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await screen.findByText("先和 Director 聊一轮，等回复完成后就能进入大纲规划。");
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(backend.writes).toHaveLength(0);
});

it("服务端已提交但响应丢失时，项目 GET 发现 OUTLINE 并导航，不重复写", async () => {
  const backend = server({ first: "lost_after_commit" });
  render(app());
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(backend.writes).toHaveLength(1);
  expect(backend.eventCount()).toBe(1);
});

it("结果未知且项目仍在灵感阶段时，继续操作先新读再以原身份重放", async () => {
  const backend = server({ first: "lost_before_commit" });
  render(app());
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  const retry = await screen.findByRole("button", { name: "继续确认阶段" });
  await waitFor(() => expect(retry).toBeEnabled());
  const offset = backend.requests.length;
  fireEvent.click(retry);
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(backend.requests.slice(offset, offset + 2)).toEqual(["GET", "POST"]);
  expect(backend.writes).toHaveLength(2);
  expect(backend.writes[1]).toMatchObject({
    key: backend.writes[0]?.key,
    body: backend.writes[0]?.body,
    trace: backend.writes[0]?.trace
  });
  expect(backend.eventCount()).toBe(1);
});

it("其他窗口先推进时显示服务端拒绝并刷新项目，不冒充本次成功", async () => {
  const backend = server({ first: "invalid_transition" });
  const client = createAppQueryClient("browser");
  client.setQueryData(qk.projects(), { pages: [{ data: [baseProject] }], pageParams: [null] });
  render(app(client));
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await screen.findByText(/暂时无法进入下一阶段/u);
  await waitFor(() => expect(document.querySelector('[data-project-status="OUTLINE"]')).toBeInTheDocument());
  expect(backend.eventCount()).toBe(0);
  expect(navigation.push).not.toHaveBeenCalled();
  expect(client.getQueryState(qk.projects())?.isInvalidated).toBe(true);
});

it("已有成功消息对但本地主回合在途时，阶段按钮不发请求", async () => {
  const backend = server({ holdDirector: true });
  render(app());
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.change(screen.getByRole("textbox", { name: "你的想法" }), { target: { value: "新一轮" } });
  fireEvent.click(screen.getByRole("button", { name: /发送消息/u }));
  await waitFor(() => expect(button).toBeDisabled());
  fireEvent.click(button);
  expect(backend.writes).toHaveLength(0);
});

it("停止等待挂起的阶段 POST，随后按原身份重新读取并继续", async () => {
  const backend = server({ first: "hold" });
  render(app());
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => {
    expect(backend.writes).toHaveLength(1);
  });
  fireEvent.click(screen.getByRole("button", { name: "停止等待" }));
  await waitFor(() => {
    expect(backend.writes[0]?.signal?.aborted).toBe(true);
  });
  const retry = await screen.findByRole("button", { name: "继续确认阶段" });
  await waitFor(() => expect(retry).toBeEnabled());
  const offset = backend.requests.length;
  fireEvent.click(retry);
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(backend.requests.slice(offset, offset + 2)).toEqual(["GET", "POST"]);
  expect(backend.writes[1]).toMatchObject({ key: backend.writes[0]?.key, body: backend.writes[0]?.body });
  backend.finishHeld();
  expect(backend.eventCount()).toBe(1);
});

it("最后一个视图离开时保留身份，返回同项目后不会自动重放", async () => {
  const backend = server({ first: "hold" });
  const client = createAppQueryClient("browser");
  const first = render(app(client));
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => {
    expect(backend.writes).toHaveLength(1);
  });
  first.unmount();
  await waitFor(() => {
    expect(backend.writes[0]?.signal?.aborted).toBe(true);
  });
  render(app(client));
  const retry = await screen.findByRole("button", { name: "继续确认阶段" });
  await waitFor(() => expect(retry).toBeEnabled());
  expect(backend.writes).toHaveLength(1);
  fireEvent.click(retry);
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(backend.writes[1]).toMatchObject({ key: backend.writes[0]?.key, body: backend.writes[0]?.body });
  expect(backend.eventCount()).toBe(1);
  backend.finishHeld();
});

it("同项目的 session 轮换会中止旧身份，新 session 不继承它", async () => {
  const backend = server({ first: "hold" });
  const session = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
  const firstClient = session.getSnapshot().client;
  const view = render(app(firstClient));
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => {
    expect(backend.writes).toHaveLength(1);
  });
  let nextClient!: QueryClient;
  act(() => {
    nextClient = session.rotateSession().client;
  });
  await waitFor(() => {
    expect(backend.writes[0]?.signal?.aborted).toBe(true);
  });
  view.rerender(app(nextClient));
  const newButton = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(newButton).toBeEnabled());
  expect(screen.queryByRole("button", { name: "继续确认阶段" })).not.toBeInTheDocument();
  expect(backend.writes).toHaveLength(1);
  backend.finishHeld();
  expect(navigation.push).not.toHaveBeenCalled();
});

it("共享 turn 租约冲突可见，继续前读取项目并复用原决策", async () => {
  const backend = server({ first: "turn_in_progress" });
  render(app());
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await screen.findByText(/当前对话仍有回复正在生成/u);
  const retry = screen.getByRole("button", { name: "继续确认阶段" });
  const offset = backend.requests.length;
  fireEvent.click(retry);
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(backend.requests.slice(offset, offset + 2)).toEqual(["GET", "POST"]);
  expect(backend.writes[1]).toMatchObject({ key: backend.writes[0]?.key, body: backend.writes[0]?.body });
  expect(backend.eventCount()).toBe(1);
});

it.each(["project.minimum_structure_missing", "auth.csrf_invalid"] as const)(
  "服务端 %s 拒绝对用户可见且不会导航",
  async (code) => {
    const backend = server({ rejection: code });
    render(app());
    const button = await screen.findByRole("button", { name: "进入大纲阶段" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await screen.findByText(code === "auth.csrf_invalid" ? /页面已过期/u : /还需要补充一些创作内容/u);
    expect(backend.eventCount()).toBe(0);
    expect(navigation.push).not.toHaveBeenCalled();
  }
);

it("成功响应属于其他项目时不能导航；恢复必须先读再复用身份", async () => {
  const backend = server({ first: "bad_response" });
  render(app());
  const button = await screen.findByRole("button", { name: "进入大纲阶段" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  const retry = await screen.findByRole("button", { name: "继续确认阶段" });
  expect(navigation.push).not.toHaveBeenCalled();
  const offset = backend.requests.length;
  fireEvent.click(retry);
  await waitFor(() => {
    expect(navigation.push).toHaveBeenCalledWith(`/projects/${projectId}/outline`);
  });
  expect(backend.requests.slice(offset, offset + 2)).toEqual(["GET", "POST"]);
  expect(backend.writes[1]).toMatchObject({ key: backend.writes[0]?.key, body: backend.writes[0]?.body });
  expect(backend.eventCount()).toBe(1);
});
