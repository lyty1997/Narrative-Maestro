// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从本章委托按钮核对响应丢失、消息归属、重挂载与同一身份重放。
 */

import {
  createUuidV7 as uuid,
  DirectorMessageCreateRequestSchema,
  type DirectorMessageResource,
  type DirectorMessageCreateRequest
} from "@narrative-maestro/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { DirectorRequests } from "../../apps/web/src/features/editor/director-requests.tsx";
import { chapterTurns } from "../../apps/web/src/features/editor/proposal-director.ts";
import { DirectorMessageIndex } from "../../apps/web/src/features/director/message-index.ts";
import { createProjectDirectorTurnController } from "../../apps/web/src/features/director/turn-ports.ts";
import { useDirectorHistory } from "../../apps/web/src/features/director/use-director-history.ts";
import { blocked, DraftFixture } from "../helpers/draft-sync.ts";
import { draftSamples } from "../helpers/draft-fixture.ts";
import { partition } from "../helpers/local-drafts.ts";

const meta = { request_id: uuid(), trace_id: uuid() };
const success = (data: unknown) => Response.json({ data, meta });
const page = (data: DirectorMessageResource[]) =>
  Response.json({
    data,
    meta,
    page: { cursor: null, next_cursor: null, has_more: false, limit: 50 }
  });
const workspace = {
  kind: "chapter",
  chapter_id: partition.chapterId,
  chapter_revision: 7,
  base_git_ref: null,
  draft_revision: 4,
  action: "draft",
  scope: "chapter"
} as const;
function pair({ client_message_id, content, workspace }: DirectorMessageCreateRequest, sequence = 1) {
  const common = { created_at: new Date().toISOString(), task_id: uuid() };
  const user_message = {
    ...common,
    sequence,
    role: "user" as const,
    id: client_message_id,
    client_message_id,
    content,
    reply_to_message_id: null,
    ...(workspace ? { workspace } : {})
  };
  const assistant_message = {
    ...common,
    sequence: sequence + 1,
    id: uuid(),
    client_message_id: null,
    role: "director" as const,
    content: "我会另写一稿。",
    reply_to_message_id: client_message_id
  };
  return { mode: "sync", task_id: common.task_id, user_message, assistant_message };
}

let fixture: DraftFixture;
let client: ReturnType<typeof createAppQueryClient>;
const choose = vi.fn();
function post(init: RequestInit | undefined) {
  if (typeof init?.body !== "string") throw new Error("缺少发送的请求");
  return DirectorMessageCreateRequestSchema.parse(JSON.parse(init.body));
}
function bind(send: (init: RequestInit) => Promise<Response>, read: (path: string) => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init: RequestInit) => {
      if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
      if (init.method === "POST") return send(init);
      return Promise.resolve(read(path));
    })
  );
}
beforeEach(async () => {
  window.localStorage.clear();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
  });
  client = createAppQueryClient("browser");
  fixture = new DraftFixture();
  await fixture.open(draftSamples.known);
  choose.mockReset();
});
afterEach(async () => {
  cleanup();
  fixture.close();
  client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});
function open() {
  if (!fixture.sync) throw new Error("没有工作稿");
  return render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(DirectorRequests, {
        state: fixture.state,
        owner: fixture.sync.signal,
        current: () => fixture.authorised,
        enabled: true,
        choose
      })
    )
  );
}
const button = (name: string) => screen.getByRole("button", { name });
const input = () => screen.getByRole("textbox", { name: /想和 Director 商量/u });
const ask = async () => {
  await waitFor(() => {
    expect(button("起草一版").hasAttribute("disabled")).toBe(false);
  });
  fireEvent.change(input(), { target: { value: "请写雾里的灯塔。" } });
  fireEvent.click(button("起草一版"));
};
function identity(init: RequestInit | undefined) {
  if (!init) throw new Error("缺少待比较的请求");
  const headers = new Headers(init.headers);
  return { body: post(init), key: headers.get("Idempotency-Key"), trace: headers.get("X-Trace-Id") };
}

it("本章问题在没有回复时也可读，跨页配对按原问题排序，不显示另一章", () => {
  const request = {
    client_message_id: uuid(),
    content: "早先的问题",
    workspace,
    response_mode: "sync" as const
  };
  const first = pair(request),
    second = pair({ ...request, client_message_id: uuid(), content: "未答的问题" }, 3);
  const other = pair(
    { ...request, client_message_id: uuid(), workspace: { ...workspace, chapter_id: uuid() } },
    4
  );
  expect(
    chapterTurns(
      [
        other.assistant_message,
        other.user_message,
        second.user_message,
        first.assistant_message,
        first.user_message
      ],
      partition.chapterId
    )
  ).toEqual([
    { question: first.user_message, reply: first.assistant_message },
    { question: second.user_message, reply: undefined }
  ]);
});

it.each([
  ["起草一版", "draft"],
  ["接着写", "continue"],
  ["只讨论", "discuss"]
])("%s 默认参考本书，切到本章再切回也不带旧选段", async (label, action) => {
  const send = vi.fn((init: RequestInit) => Promise.resolve(success(pair(post(init)))));
  bind(send, () => page([]));
  open();
  await waitFor(() => expect(button(label)).toBeEnabled());
  if (action !== "draft") {
    fireEvent.click(button("只看选段"));
    fireEvent.click(button("参考本章"));
    fireEvent.click(button("参考本书"));
  }
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(button(label));
  await waitFor(() => {
    expect(send).toHaveBeenCalledTimes(1);
  });
  const sent = post(send.mock.calls[0]?.[0]).workspace;
  expect(sent).toMatchObject({ scope: "book", action });
  expect(sent).not.toHaveProperty("selection");
});

it.each([
  ["只讨论", "discuss"],
  ["起草一版", "draft"],
  ["接着写", "continue"],
  ["请改写选中的文字", "rewrite"]
])("选段模式点击%s只发送选段范围", async (label, action) => {
  const writes: DirectorMessageCreateRequest[] = [];
  bind(
    (init) => {
      const body = post(init);
      writes.push(body);
      return Promise.resolve(success(pair(body)));
    },
    () => page([])
  );
  open();
  await waitFor(() => expect(button("只看选段")).toBeEnabled());
  fireEvent.click(button("只看选段"));
  const area = screen.getByLabelText("选择改写范围");
  if (!(area instanceof HTMLTextAreaElement)) throw new Error("缺少选段框");
  area.setSelectionRange(1, 3);
  fireEvent.click(button(label));
  await waitFor(() => {
    expect(writes.map((row) => row.workspace)).toEqual([
      expect.objectContaining({ scope: "selection", selection: { start: 1, end: 3 }, action })
    ]);
  });
  expect(button("只看选段")).toHaveAttribute("aria-pressed", "true");
});

it("未选文字不扩大范围，切回整章并再次点击才发送", async () => {
  const send = vi.fn((init: RequestInit) => Promise.resolve(success(pair(post(init)))));
  bind(send, () => page([]));
  open();
  await waitFor(() => expect(button("只看选段")).toBeEnabled());
  fireEvent.click(button("只看选段"));
  fireEvent.click(button("只讨论"));
  expect(screen.getByText(/请先选中/u)).toBeVisible();
  fireEvent.click(button("参考本章"));
  expect(screen.getByText(/整章正文和关联安排/u)).toBeVisible();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(button("只讨论"));
  await waitFor(() => {
    expect(send).toHaveBeenCalledTimes(1);
  });
  expect(post(send.mock.calls[0]?.[0]).workspace).toMatchObject({ scope: "chapter", action: "discuss" });
});

it("相同选段和建议跨 HTTP 回读仍是同一消息，选段或建议变化则拒绝", () => {
  const { user_message, assistant_message } = pair({
    client_message_id: uuid(),
    content: "改写",
    response_mode: "sync",
    workspace: { ...workspace, action: "rewrite", scope: "selection", selection: { start: 1, end: 3 } }
  });
  const reply = { ...assistant_message, proposal: { kind: "writing" as const, writing_id: uuid() } };
  const history = new DirectorMessageIndex([user_message, reply]);
  expect(history.merge(structuredClone([user_message, reply]))).toBe(history);
  expect(() =>
    history.merge([
      { ...user_message, workspace: { ...workspace, scope: "selection", selection: { start: 0, end: 3 } } }
    ])
  ).toThrow();
  expect(() => history.merge([{ ...reply, proposal: { kind: "writing", writing_id: uuid() } }])).toThrow();
});

it("主会话和本章面板同时读同一对消息，普通历史不能冒充带原章的回执", async () => {
  const item = pair({ workspace, client_message_id: uuid(), response_mode: "sync", content: "请起草。" });
  const { workspace: source, ...question } = item.user_message;
  const proposal = { kind: "writing" as const, writing_id: uuid() };
  const reply = { ...item.assistant_message, proposal };
  bind(
    () => Promise.reject(new Error("只读历史不应发送")),
    (path) =>
      page(
        path.includes("include_workspace=true")
          ? [reply, item.user_message]
          : [item.assistant_message, question]
      )
  );
  const { result } = renderHook(
    () => ({
      main: useDirectorHistory(partition.projectId),
      chapter: useDirectorHistory(partition.projectId, undefined, "workspace")
    }),
    { wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children) }
  );
  await waitFor(() => {
    expect(result.current.chapter.history?.messages).toEqual([item.user_message, reply]);
    expect(result.current.main.history?.messages).toEqual([question, item.assistant_message]);
  });
  expect(source).toEqual(workspace);
  expect(result.current.chapter.history?.includesWorkspace).toBe(true);
  expect(result.current.main.history?.includesWorkspace).toBe(false);
});

it("服务端已有问题但响应断开时，先读历史，重挂载和再次点击都不能生成第二份委托", async () => {
  const writes: RequestInit[] = [];
  const order: string[] = [];
  let sent: ReturnType<typeof pair> | undefined;
  const pending = blocked<null>();
  bind(
    (init) => {
      writes.push(init);
      order.push("POST");
      sent ??= pair(post(init));
      return writes.length === 1
        ? Promise.reject(new TypeError("连接中断"))
        : pending.promise.then(() => success(sent));
    },
    (path) => {
      if (sent) order.push(path.includes("include_workspace=true") ? "GET" : "普通历史");
      return page(sent ? [sent.user_message] : []);
    }
  );
  const view = open();
  await ask();
  await waitFor(() => {
    expect(writes.length).toBeGreaterThan(0);
  });
  await waitFor(() => {
    expect(button("查看本章对话").hasAttribute("disabled")).toBe(false);
  });
  fireEvent.click(button("查看本章对话"));
  await waitFor(() => {
    expect(order).toContain("GET");
  });
  await waitFor(() => {
    expect(button("查看本章对话").hasAttribute("disabled")).toBe(false);
  });
  fireEvent.click(button("起草一版"));
  await waitFor(() => {
    expect(writes).toHaveLength(2);
  });
  expect(writes.map(identity)).toEqual([identity(writes[0]), identity(writes[0])]);
  expect(order.slice(0, 3)).toEqual(["POST", "GET", "POST"]);
  expect(screen.getAllByText(/请写雾里的灯塔/u, { selector: "p" })).toHaveLength(1);
  expect(button("起草一版").hasAttribute("disabled")).toBe(true);
  view.unmount();
  open();
  expect((input() as HTMLTextAreaElement).value).toBe("请写雾里的灯塔。");
  await screen.findByRole("button", { name: "继续核对这次委托" });
  expect(writes).toHaveLength(2);
  fireEvent.click(button("继续核对这次委托"));
  await waitFor(() => {
    expect(writes).toHaveLength(3);
  });
  expect(identity(writes[2])).toEqual(identity(writes[0]));
  act(() => {
    pending.finish(null);
  });
  await screen.findByText(/我会另写一稿/u, { selector: "p" });
  await waitFor(() => {
    expect((input() as HTMLTextAreaElement).value).toBe("");
  });
  expect(screen.getAllByText(/请写雾里的灯塔/u, { selector: "p" })).toHaveLength(1);
});

it("仅从历史读到消息对时保留输入与身份，主会话也能继续核对原委托", async () => {
  const writes: RequestInit[] = [];
  let sent: ReturnType<typeof pair> | undefined;
  bind(
    (init) => {
      writes.push(init);
      sent ??= pair(post(init));
      return writes.length === 1 ? Promise.reject(new TypeError("断线")) : Promise.resolve(success(sent));
    },
    () => page(sent ? [sent.assistant_message, sent.user_message] : [])
  );
  open();
  const main = createProjectDirectorTurnController(client, partition.projectId);
  try {
    await ask();
    await waitFor(() => {
      expect(main.getSnapshot().turn?.status).toBe("succeeded");
    });
    expect(main.getSnapshot().turn?.settlement).toBeNull();
    expect(main.getSnapshot().turn?.intent.body).toEqual(post(writes[0]));
    expect(writes).toHaveLength(1);
    expect((input() as HTMLTextAreaElement).value).toBe("请写雾里的灯塔。");
    expect(button("起草一版").hasAttribute("disabled")).toBe(true);
    fireEvent.change(input(), { target: { value: "新的提问" } });
    await act(async () => {
      await main.continueReconciliation(main.getSnapshot().turn?.intent.key);
    });
    await waitFor(() => {
      expect(main.getSnapshot().turn?.settlement?.type).toBe("sync_response");
    });
    expect(writes).toHaveLength(2);
    expect(identity(writes[1])).toEqual(identity(writes[0]));
    expect((input() as HTMLTextAreaElement).value).toBe("新的提问");
  } finally {
    await main.dispose();
  }
});

it("读到回复以后仍需显式另开一轮，原回执可继续核对且不覆盖下一次的提问", async () => {
  const writes: RequestInit[] = [];
  const rows: DirectorMessageResource[] = [];
  bind(
    (init) => {
      writes.push(init);
      const request = post(init);
      const item = pair(request, rows.length + 1);
      rows.unshift(item.assistant_message, item.user_message);
      return writes.length === 1 ? Promise.reject(new TypeError("接收中断")) : Promise.resolve(success(item));
    },
    () => page(rows)
  );
  open();
  const main = createProjectDirectorTurnController(client, partition.projectId);
  try {
    await ask();
    const explicit = await screen.findByRole("checkbox", { name: /再问一次/u });
    expect(button("起草一版")).toBeDisabled();
    expect(() => main.send("意外再次点击")).toThrow();
    expect(writes).toHaveLength(1);
    fireEvent.click(explicit);
    fireEvent.change(input(), { target: { value: "写灯塔守夜人。" } });
    fireEvent.click(button("起草一版"));
    await waitFor(() => {
      expect(main.getSnapshot().turn?.settlement?.type).toBe("sync_response");
    });
    expect(writes).toHaveLength(2);
    expect(identity(writes[0]).key).not.toBe(identity(writes[1]).key);
    expect(post(writes[0]).client_message_id).not.toBe(post(writes[1]).client_message_id);
    expect(main.getSnapshot().retainedTurns[0]?.turn.intent.body).toEqual(post(writes[0]));
    expect(screen.getByRole("button", { name: "继续核对这次委托" })).toBeEnabled();
  } finally {
    await main.dispose();
  }
});

it.each(["取得令牌", "取令牌断线", "停止等待", "关闭重开"] as const)(
  "发出前已失去编辑权，%s 后不得绕过检查委托旧稿",
  async (action) => {
    const csrf = blocked<Response>();
    const writes: RequestInit[] = [];
    const read = vi
      .fn(() => Promise.resolve(success({ csrf_token: "token" })))
      .mockReturnValueOnce(csrf.promise);
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return read();
        if (init.method === "POST") {
          writes.push(init);
          return Promise.resolve(success(pair(post(init))));
        }
        return Promise.resolve(page([]));
      })
    );
    const view = open();
    await ask();
    await waitFor(() => {
      expect(read).toHaveBeenCalledOnce();
    });
    fixture.authorised = false;
    if (action === "停止等待") fireEvent.click(button("稍后再看"));
    if (action === "关闭重开") {
      view.unmount();
      open();
    }
    if (action === "取令牌断线") csrf.fail(new TypeError("连接中断"));
    else csrf.finish(success({ csrf_token: "token" }));
    await waitFor(() => {
      expect(button("起草一版")).toBeEnabled();
    });
    expect(writes).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "继续核对这次委托" })).toBeNull();
    expect((input() as HTMLTextAreaElement).value).toBe("请写雾里的灯塔。");
  }
);

it("已发出的委托超时后仍按原身份核对，迟到的首个响应不能改写结果", async () => {
  vi.useFakeTimers();
  const stuck = blocked<Response>();
  const writes: RequestInit[] = [];
  const order: string[] = [];
  let sent: ReturnType<typeof pair> | undefined;
  bind(
    (init) => {
      order.push("POST");
      writes.push(init);
      sent ??= pair(post(init));
      return writes.length === 1 ? stuck.promise : Promise.resolve(success(sent));
    },
    (path) => {
      order.push(path.includes("include_workspace=true") ? "GET" : "普通历史");
      return page(
        sent ? (writes.length === 1 ? [sent.user_message] : [sent.assistant_message, sent.user_message]) : []
      );
    }
  );
  const main = createProjectDirectorTurnController(client, partition.projectId);
  try {
    const sending = main.send("请写雾里的灯塔。", { workspace, current: () => fixture.authorised });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(order).toEqual(["POST"]);
    fixture.authorised = false;
    await vi.advanceTimersByTimeAsync(1);
    await sending;
    expect(order).toEqual(["POST", "GET", "POST", "GET"]);
    expect(writes[0]?.signal?.aborted).toBe(true);
    expect(identity(writes[1])).toEqual(identity(writes[0]));
    expect(main.getSnapshot().turn?.settlement?.type).toBe("sync_response");
    const after = main.getSnapshot();
    stuck.finish(success(pair(post(writes[0]))));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(main.getSnapshot()).toBe(after);
    expect(writes).toHaveLength(2);
  } finally {
    await main.dispose();
    vi.useRealTimers();
  }
});

it.each(["POST", "GET"])("同一提问指向另一章的 %s 不能完成本次委托或重发", async (mode) => {
  const writes: RequestInit[] = [];
  let sent: ReturnType<typeof pair> | undefined;
  bind(
    (init) => {
      writes.push(init);
      const request = post(init);
      if (!request.workspace) throw new Error("缺少本章依据");
      sent = pair({ ...request, workspace: { ...request.workspace, chapter_id: uuid() } });
      return mode === "POST" ? Promise.resolve(success(sent)) : Promise.reject(new TypeError("断线"));
    },
    () => page(sent ? [sent.assistant_message, sent.user_message] : [])
  );
  open();
  await ask();
  await screen.findByText(/找不到对应的回信/u);
  expect(writes).toHaveLength(1);
  expect(button("起草一版")).toBeDisabled();
  expect(screen.queryByRole("button", { name: "继续核对这次委托" })).toBeNull();
  expect(screen.queryByText(/我会另写一稿/u)).toBeNull();
  expect((input() as HTMLTextAreaElement).value).toBe("请写雾里的灯塔。");
});
