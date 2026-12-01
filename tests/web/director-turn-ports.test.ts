// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实 QueryClient、历史 hook 与受控 HTTP 验证 Director 发送及缓存对账接线。
 */

import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement, type PropsWithChildren, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { useLocalQueryValue } from "../../apps/web/src/api/use-local-query-value.ts";
import { sendDirectorMessage, type DirectorHistoryPage } from "../../apps/web/src/features/director/api.ts";
import {
  createDirectorTurnController,
  DirectorTurnControllerError,
  type DirectorTurnController
} from "../../apps/web/src/features/director/turn-controller.ts";
import { createDirectorTurnPorts } from "../../apps/web/src/features/director/turn-ports.ts";
import { useDirectorHistory } from "../../apps/web/src/features/director/use-director-history.ts";
import { useProjectDetail } from "../../apps/web/src/features/workspace/use-project-detail.ts";
import { WorkspaceProjectBoundary } from "../../apps/web/src/features/workspace/workspace-shell.tsx";
import { markProjectReconciliation } from "../../apps/web/src/api/project-reconciliation.ts";

function id(n: number): string {
  return `018f0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}
const projectId = id(50);
const traceId = id(90);
const meta = { request_id: id(80), trace_id: traceId };
const user = {
  id: id(1),
  client_message_id: id(1),
  role: "user" as const,
  content: "海边",
  sequence: 1,
  task_id: id(10),
  reply_to_message_id: null,
  created_at: "2026-12-01T00:00:00Z"
};
const reply = {
  id: id(2),
  client_message_id: null,
  role: "director" as const,
  content: "继续",
  sequence: 2,
  task_id: id(10),
  reply_to_message_id: user.id,
  created_at: "2026-12-01T00:00:01Z"
};
const syncResponse = { mode: "sync", user_message: user, assistant_message: reply, task_id: user.task_id };
const empty: DirectorHistoryPage = { items: [], cursor: null, next_cursor: null };
const complete: DirectorHistoryPage = { items: [reply, user], cursor: null, next_cursor: null };

function success(data: unknown): Response {
  return Response.json({ data, meta });
}

function pageResponse(page: DirectorHistoryPage): Response {
  return Response.json({
    data: page.items,
    meta,
    page: {
      cursor: page.cursor,
      next_cursor: page.next_cursor,
      has_more: page.next_cursor !== null,
      limit: 50
    }
  });
}

function controlled<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let client: ReturnType<typeof createAppQueryClient>;
const controllers: DirectorTurnController[] = [];

function createController(): DirectorTurnController {
  const controller = createDirectorTurnController({
    ports: createDirectorTurnPorts(client, projectId),
    createMessageId: () => user.id,
    createKey: () => parseIdempotencyKey(`director.message.create:${id(100)}`),
    createTraceId: () => traceId
  });
  controllers.push(controller);
  return controller;
}

beforeEach(() => {
  client = createAppQueryClient("browser");
  window.localStorage.clear();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
  });
});

afterEach(async () => {
  cleanup();
  await Promise.all(controllers.splice(0).map((controller) => controller.dispose()));
  onlineManager.setOnline(true);
  client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("Director turn 真实 transport 与历史缓存", () => {
  it("真实 CSRF 刷新仍被拒绝时不结算原 POST，稍后由原消息对恢复", async () => {
    const writes: RequestInit[] = [];
    let committed = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes.push(init);
          if (writes.length === 1) return Promise.reject(new TypeError("丢失服务端响应"));
          return Promise.resolve(
            Response.json({ error_code: "auth.csrf_invalid", params: {}, ...meta }, { status: 403 })
          );
        }
        return Promise.resolve(pageResponse(committed ? complete : empty));
      })
    );
    const controller = createController();
    await controller.send("海边");
    await waitFor(() => {
      expect(writes).toHaveLength(3);
    });
    expect(controller.getSnapshot()).toMatchObject({ turn: { status: "processing" }, reconciling: true });
    expect(() => controller.send("新消息")).toThrow(DirectorTurnControllerError);
    expect(writes.every((write) => write.body === writes[0]?.body)).toBe(true);
    expect(
      writes.every(
        (write) =>
          new Headers(write.headers).get("Idempotency-Key") ===
          new Headers(writes[0]?.headers).get("Idempotency-Key")
      )
    ).toBe(true);
    committed = true;
    await waitFor(
      () => {
        expect(controller.getSnapshot().turn?.status).toBe("succeeded");
      },
      { timeout: 4_000 }
    );
    expect(writes).toHaveLength(3);
  });

  it("sync POST 后按相同 trace 重读并更新挂载中的历史视图", async () => {
    const calls: { path: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init: RequestInit) => {
        calls.push({ path: input, init });
        if (input === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") return Promise.resolve(success(syncResponse));
        return Promise.resolve(pageResponse(complete));
      })
    );
    client.setQueryData(qk.directorMessages(projectId), { pages: [empty], pageParams: [null] });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    const controller = createController();
    await act(async () => {
      await controller.send(" 海边 ");
    });
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([user, reply]);
    });
    expect(calls.map((call) => [call.path, call.init.method])).toEqual([
      ["/api/auth/csrf", "GET"],
      [`/api/v1/projects/${projectId}/director/messages`, "POST"],
      [`/api/v1/projects/${projectId}/director/messages?limit=50`, "GET"]
    ]);
    const post = calls[1];
    const get = calls[2];
    if (typeof post?.init.body !== "string") throw new Error("POST 缺少 JSON 正文");
    expect(JSON.parse(post.init.body)).toEqual({
      client_message_id: user.id,
      content: "海边",
      response_mode: "sync"
    });
    expect(new Headers(post.init.headers).get("Idempotency-Key")).toBe(`director.message.create:${id(100)}`);
    expect(new Headers(post.init.headers).get("X-CSRF-Token")).toBe("csrf-token");
    expect(new Headers(post.init.headers).get("X-Trace-Id")).toBe(traceId);
    expect(new Headers(get?.init.headers).get("X-Trace-Id")).toBe(traceId);
    expect(controller.getSnapshot().turn?.status).toBe("succeeded");
  });

  it("processing 先 GET 再 POST，实际请求复用 body/key/trace", async () => {
    const calls: { path: string; init: RequestInit }[] = [];
    let writes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init: RequestInit) => {
        calls.push({ path: input, init });
        if (input === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes++;
          if (writes === 1)
            return Promise.resolve(
              Response.json(
                { error_code: "request.idempotency_in_progress", params: {}, ...meta },
                { status: 409 }
              )
            );
          return Promise.resolve(success(syncResponse));
        }
        return Promise.resolve(pageResponse(writes === 1 ? empty : complete));
      })
    );
    const controller = createController();
    await controller.send("海边");
    await vi.waitFor(() => {
      expect(controller.getSnapshot().turn?.status).toBe("succeeded");
    });
    await vi.waitFor(() => {
      expect(calls).toHaveLength(5);
    });
    expect(calls.map((call) => call.init.method)).toEqual(["GET", "POST", "GET", "POST", "GET"]);
    const first = calls[1];
    const replay = calls[3];
    expect(replay?.init.body).toBe(first?.init.body);
    expect(new Headers(replay?.init.headers).get("Idempotency-Key")).toBe(
      new Headers(first?.init.headers).get("Idempotency-Key")
    );
    expect(calls.every((call) => new Headers(call.init.headers).get("X-Trace-Id") === traceId)).toBe(true);
  });

  it("真实历史 GET 在截止后才返回时不提交缓存，也不重放 POST", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const pending = controlled<Response>();
    const calls: { path: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        calls.push({ path, init });
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST")
          return Promise.resolve(
            Response.json(
              { error_code: "request.idempotency_in_progress", params: {}, ...meta },
              { status: 409 }
            )
          );
        return pending.promise;
      })
    );
    try {
      const controller = createController();
      await controller.send("海边");
      await vi.waitFor(() => {
        expect(calls).toHaveLength(3);
      });
      const historySignal = calls[2]?.init.signal;
      now.mockReturnValue(30_000);
      pending.resolve(pageResponse(complete));
      await vi.waitFor(() => {
        expect(controller.getSnapshot().turn?.status).toBe("outcome_unknown");
      });
      expect(historySignal?.aborted).toBe(true);
      expect(client.getQueryData(qk.directorMessages(projectId))).toBeUndefined();
      expect(calls).toHaveLength(3);
    } finally {
      pending.resolve(pageResponse(complete));
      now.mockRestore();
    }
  });

  it("历史分页第一页在截止后返回时，不启动下一页 GET", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const pending = controlled<Response>();
    const calls: { path: string; init: RequestInit }[] = [];
    const oldPages = {
      pages: [
        { ...empty, next_cursor: "old" },
        { ...empty, cursor: "old" }
      ],
      pageParams: [null, "old"]
    };
    client.setQueryData(qk.directorMessages(projectId), oldPages);
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        calls.push({ path, init });
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST")
          return Promise.resolve(
            Response.json(
              { error_code: "request.idempotency_in_progress", params: {}, ...meta },
              { status: 409 }
            )
          );
        return path.endsWith("?limit=50")
          ? pending.promise
          : Promise.resolve(pageResponse({ ...empty, cursor: "fresh" }));
      })
    );
    try {
      const controller = createController();
      await controller.send("海边");
      await vi.waitFor(() => {
        expect(calls).toHaveLength(3);
      });
      now.mockReturnValue(30_000);
      pending.resolve(pageResponse({ ...empty, items: [user], next_cursor: "fresh" }));
      await vi.waitFor(() => {
        expect(controller.getSnapshot().turn?.status).toBe("outcome_unknown");
      });
      expect(calls).toHaveLength(3);
      expect(client.getQueryData(qk.directorMessages(projectId))).toEqual(oldPages);
    } finally {
      pending.resolve(pageResponse({ ...empty, items: [user], next_cursor: "fresh" }));
      now.mockRestore();
    }
  });

  it("项目对账 GET 在截止后返回时，不提交阶段并标记缓存未确认", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const pending = controlled<Response>();
    const oldProject = {
      id: projectId,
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
    };
    const calls: { path: string; init: RequestInit }[] = [];
    let writes = 0;
    client.setQueryData(qk.project(projectId), oldProject);
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        calls.push({ path, init });
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST")
          return Promise.resolve(
            Response.json(
              {
                error_code: ++writes === 1 ? "request.idempotency_in_progress" : "director.turn_superseded",
                params: {},
                ...meta
              },
              { status: 409 }
            )
          );
        return path.endsWith("?limit=50") ? Promise.resolve(pageResponse(empty)) : pending.promise;
      })
    );
    try {
      const controller = createController();
      await controller.send("海边");
      await vi.waitFor(() => {
        expect(calls.some((call) => call.path === `/api/v1/projects/${projectId}`)).toBe(true);
      });
      now.mockReturnValue(30_000);
      pending.resolve(success({ ...oldProject, status: "OUTLINE" }));
      await vi.waitFor(() => {
        expect(controller.getSnapshot().projectRefreshError).toBeInstanceOf(Error);
      });
      expect(client.getQueryData(qk.project(projectId))).toEqual(oldProject);
      expect(client.getQueryState(qk.project(projectId))?.isInvalidated).toBe(true);
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
    } finally {
      pending.resolve(success({ ...oldProject, status: "OUTLINE" }));
      now.mockRestore();
    }
  });

  it("replay 的 CSRF 刷新跨过截止时间时，不再发出后续 POST", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const token = controlled<Response>();
    let tokenLoads = 0;
    let writes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") {
          tokenLoads++;
          return tokenLoads === 1 ? Promise.resolve(success({ csrf_token: "csrf-token" })) : token.promise;
        }
        if (init.method === "POST") {
          writes++;
          return Promise.resolve(
            Response.json(
              {
                error_code: writes === 2 ? "auth.csrf_invalid" : "request.idempotency_in_progress",
                params: {},
                ...meta
              },
              { status: writes === 2 ? 403 : 409 }
            )
          );
        }
        return Promise.resolve(pageResponse(empty));
      })
    );
    try {
      const controller = createController();
      await controller.send("海边");
      await vi.waitFor(() => {
        expect(tokenLoads).toBe(2);
      });
      expect(writes).toBe(2);
      now.mockReturnValue(30_000);
      token.resolve(success({ csrf_token: "fresh-csrf-token" }));
      await vi.waitFor(() => {
        expect(controller.getSnapshot().turn?.status).toBe("outcome_unknown");
      });
      expect(writes).toBe(2);
    } finally {
      token.resolve(success({ csrf_token: "fresh-csrf-token" }));
      now.mockRestore();
    }
  });

  it("共享 CSRF 加载时，一个操作过期不会阻止另一个操作发送", async () => {
    const token = controlled<Response>();
    const keys: (string | null)[] = [];
    let tokenLoads = 0;
    let firstActive = true;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") {
          tokenLoads++;
          return token.promise;
        }
        keys.push(new Headers(init.headers).get("Idempotency-Key"));
        return Promise.resolve(success(syncResponse));
      })
    );
    const body = { client_message_id: user.id, content: user.content, response_mode: "sync" as const };
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const first = sendDirectorMessage(
      projectId,
      body,
      {
        traceId,
        idempotencyKey: parseIdempotencyKey(`director.message.create:${id(101)}`),
        signal: firstAbort.signal
      },
      () => {
        if (!firstActive) throw new Error("第一个操作已过期");
      }
    );
    const second = sendDirectorMessage(
      projectId,
      body,
      {
        traceId,
        idempotencyKey: parseIdempotencyKey(`director.message.create:${id(102)}`),
        signal: secondAbort.signal
      },
      () => undefined
    );
    const results = Promise.allSettled([first, second]);
    try {
      await vi.waitFor(() => {
        expect(tokenLoads).toBe(1);
      });
      firstActive = false;
      token.resolve(success({ csrf_token: "csrf-token" }));
      const [expired, current] = await results;
      expect(expired).toMatchObject({ status: "rejected", reason: { message: "第一个操作已过期" } });
      expect(current).toMatchObject({ status: "fulfilled", value: syncResponse });
      expect(keys).toEqual([`director.message.create:${id(102)}`]);
      expect(tokenLoads).toBe(1);
    } finally {
      token.resolve(success({ csrf_token: "csrf-token" }));
      firstAbort.abort();
      secondAbort.abort();
      await results;
    }
  });

  it("终态和可重试共用 Gateway 错误码时，显式新 turn 与原 key 重放有不同身份", async () => {
    const posts: { body: string; key: string | null }[] = [];
    let currentPair: typeof syncResponse | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          if (typeof init.body !== "string") throw new Error("缺少请求正文");
          posts.push({ body: init.body, key: new Headers(init.headers).get("Idempotency-Key") });
          if (posts.length < 3)
            return Promise.resolve(
              Response.json(
                { error_code: "llm.gateway_circuit_tripped", params: {}, ...meta },
                { status: 503 }
              )
            );
          const nextUser = {
            ...user,
            id: id(3),
            client_message_id: id(3),
            content: "重新开始",
            task_id: id(20)
          };
          const nextReply = { ...reply, id: id(4), reply_to_message_id: nextUser.id, task_id: id(20) };
          currentPair = {
            mode: "sync",
            user_message: nextUser,
            assistant_message: nextReply,
            task_id: id(20)
          };
          return Promise.resolve(success(currentPair));
        }
        return Promise.resolve(
          pageResponse(
            currentPair
              ? { ...empty, items: [currentPair.assistant_message, currentPair.user_message] }
              : empty
          )
        );
      })
    );
    let messages = 0;
    let keys = 0;
    const controller = createDirectorTurnController({
      ports: createDirectorTurnPorts(client, projectId),
      createMessageId: () => (++messages === 1 ? id(1) : id(3)),
      createKey: () => parseIdempotencyKey(`director.message.create:${id(100 + ++keys)}`),
      createTraceId: () => traceId
    });
    controllers.push(controller);
    await controller.send("海边");
    await controller.retry();
    expect(posts[1]).toEqual(posts[0]);
    await controller.startNewTurn("重新开始");
    expect(posts[2]?.key).not.toBe(posts[0]?.key);
    expect(JSON.parse(posts[2]?.body ?? "{}")).toMatchObject({
      client_message_id: id(3),
      content: "重新开始"
    });
    expect(controller.getSnapshot().retainedTurns[0]).toMatchObject({
      turn: { status: "retryable", intent: { body: { client_message_id: id(1) } } },
      error: { errorCode: "llm.gateway_circuit_tripped" }
    });
    expect(controller.getSnapshot().turn?.status).toBe("succeeded");
  });

  it("superseded 同时重读项目与历史，两个真实 GET 共用操作 trace", async () => {
    const calls: { path: string; init: RequestInit }[] = [];
    const project = {
      id: projectId,
      title: "航海",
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
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        calls.push({ path, init });
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST")
          return Promise.resolve(
            Response.json(
              {
                error_code: "director.turn_superseded",
                params: {},
                ...meta
              },
              { status: 409 }
            )
          );
        return Promise.resolve(path.endsWith("?limit=50") ? pageResponse(empty) : success(project));
      })
    );
    const controller = createController();
    await controller.send("海边");
    expect(controller.getSnapshot().turn).toMatchObject({
      status: "failed_final",
      settlement: { reason: "director.turn_superseded" }
    });
    expect(client.getQueryData(qk.project(projectId))).toEqual(project);
    expect(calls.map((call) => call.path)).toContain(`/api/v1/projects/${projectId}`);
    expect(calls.every((call) => new Headers(call.init.headers).get("X-Trace-Id") === traceId)).toBe(true);
  });

  it("项目对账 GET 失败后既有缓存必须失效", async () => {
    const key = qk.project(projectId);
    client.setQueryData(key, { status: "INSPIRATION" });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("网络错误")))
    );
    await expect(
      createDirectorTurnPorts(client, projectId).readProject?.({
        signal: new AbortController().signal,
        traceId
      })
    ).rejects.toThrow();
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("成功后历史 GET 失败，下一回合仍可在真实历史视图看到已确认消息，恢复后由分页接手", async () => {
    let posts = 0;
    let historyAvailable = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          if (++posts === 1) return Promise.resolve(success(syncResponse));
          return Promise.resolve(
            Response.json({ error_code: "content_safety.blocked", params: {}, ...meta }, { status: 422 })
          );
        }
        if (historyAvailable) return Promise.resolve(pageResponse(complete));
        return Promise.resolve(
          Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
        );
      })
    );
    const key = qk.directorMessages(projectId);
    client.setQueryData(key, { pages: [empty], pageParams: [null] });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    let ids = 0;
    const controller = createDirectorTurnController({
      ports: createDirectorTurnPorts(client, projectId),
      createMessageId: () => id(++ids),
      createKey: () => parseIdempotencyKey(`director.message.create:${id(100 + ids)}`),
      createTraceId: () => traceId
    });
    controllers.push(controller);
    await act(async () => {
      await controller.send("海边");
    });
    expect(controller.getSnapshot().historyError).not.toBeNull();
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([user, reply]);
    });
    await act(async () => {
      await controller.send("新消息");
    });
    expect(controller.getSnapshot().retainedTurns[0]?.turn.view).toMatchObject({ kind: "paired" });
    expect(controller.getSnapshot().historyError).not.toBeNull();
    expect(view.result.current.history?.messages).toEqual([user, reply]);
    historyAvailable = true;
    await act(async () => {
      await view.result.current.refetch();
    });
    await waitFor(() => {
      expect(client.getQueryData(qk.directorMessageEvidence(projectId))).toEqual([]);
      expect(view.result.current.history?.messages).toEqual([user, reply]);
    });
  });

  it("没有任何历史缓存时也保留成功证据，且不伪造完整分页", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") return Promise.resolve(success(syncResponse));
        return Promise.resolve(
          Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
        );
      })
    );
    const controller = createController();
    await controller.send("海边");
    expect(client.getQueryData(qk.directorMessages(projectId))).toBeUndefined();
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([user, reply]);
    });
    expect(view.result.current.history?.hasNextPage).toBe(true);
    expect(client.getQueryData(qk.directorMessages(projectId))).toBeUndefined();
  });

  it("旧共享历史 GET 迟到覆盖分页缓存时，成功证据仍在已挂载视图中", async () => {
    const older = controlled<Response>();
    let gets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") return Promise.resolve(success(syncResponse));
        if (++gets === 1) return older.promise;
        return Promise.resolve(
          Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
        );
      })
    );
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    await waitFor(() => {
      expect(gets).toBe(1);
    });
    const controller = createController();
    await act(async () => {
      await controller.send("海边");
    });
    await act(async () => {
      older.resolve(pageResponse(empty));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(client.getQueryData(qk.directorMessages(projectId))).toEqual({
        pages: [empty],
        pageParams: [null]
      });
      expect(view.result.current.history?.messages).toEqual([user, reply]);
    });
    expect(client.getQueryData(qk.directorMessageEvidence(projectId))).toEqual([user, reply]);
  });

  it("证据与已提交历史相矛盾时报告完整性错误，不靠同 ID 丢弃证据", async () => {
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    client.setQueryData(qk.directorMessages(projectId), { pages: [empty], pageParams: [null] });
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    await act(async () => {
      createDirectorTurnPorts(client, projectId).retainHistory?.([user, reply]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([user, reply]);
    });
    const conflictingUser = { ...user, content: "不同正文" };
    await act(async () => {
      client.setQueryData(qk.directorMessages(projectId), {
        pages: [{ ...empty, items: [reply, conflictingUser] }],
        pageParams: [null]
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.history).toBeUndefined();
      expect(view.result.current.error).toMatchObject({ reason: "conflicting_message" });
    });
    expect(client.getQueryData(qk.directorMessageEvidence(projectId))).toEqual([user, reply]);
  });

  it("额外证据不能修补原始完整历史缺失的回复目标", async () => {
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    client.setQueryData(qk.directorMessages(projectId), {
      pages: [{ ...empty, items: [reply] }],
      pageParams: [null]
    });
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    await act(async () => {
      createDirectorTurnPorts(client, projectId).retainHistory?.([user]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.history).toBeUndefined();
      expect(view.result.current.error).toMatchObject({ reason: "missing_target" });
    });
    expect(client.getQueryData(qk.directorMessageEvidence(projectId))).toEqual([user]);
  });

  it("挂载中移除证据条目后，新建证据仍能送达历史视图", async () => {
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    client.setQueryData(qk.directorMessages(projectId), { pages: [empty], pageParams: [null] });
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    await act(async () => {
      createDirectorTurnPorts(client, projectId).retainHistory?.([user, reply]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([user, reply]);
    });
    const nextUser = { ...user, id: id(3), client_message_id: id(3), task_id: id(20), sequence: 3 };
    const nextReply = { ...reply, id: id(4), reply_to_message_id: id(3), task_id: id(20), sequence: 4 };
    await act(async () => {
      client.removeQueries({ queryKey: qk.directorMessageEvidence(projectId), exact: true });
      createDirectorTurnPorts(client, projectId).retainHistory?.([nextUser, nextReply]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([nextUser, nextReply]);
    });
  });

  it("本地证据由全部视图共享保活，最后一个视图离开后正常回收", async () => {
    const defaults = client.getDefaultOptions();
    client.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, gcTime: 40 } });
    client.setQueryData(qk.directorMessages(projectId), { pages: [empty], pageParams: [null] });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const first = renderHook(() => useDirectorHistory(projectId), { wrapper });
    const second = renderHook(() => useDirectorHistory(projectId), { wrapper });
    await act(async () => {
      createDirectorTurnPorts(client, projectId).retainHistory?.([user, reply]);
      await Promise.resolve();
    });
    const key = qk.directorMessageEvidence(projectId);
    await waitFor(() => {
      expect(client.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(2);
    });
    first.unmount();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(client.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(1);
    expect(second.result.current.history?.messages).toEqual([user, reply]);
    second.unmount();
    await waitFor(() => {
      expect(client.getQueryData(key)).toBeUndefined();
    });
  });

  it.each(["history", "project"] as const)(
    "%s 读取超时即刻失效，即使 transport 忽略 abort",
    async (resource) => {
      const key = resource === "history" ? qk.directorMessages(projectId) : qk.project(projectId);
      const original =
        resource === "history" ? { pages: [empty], pageParams: [null] } : { status: "INSPIRATION" };
      client.setQueryData(key, original);
      const pending = controlled<Response>();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => pending.promise)
      );
      const signal = new AbortController();
      const ports = createDirectorTurnPorts(client, projectId);
      const reading =
        resource === "history"
          ? ports.readHistory({ signal: signal.signal, traceId })
          : ports.readProject?.({ signal: signal.signal, traceId });
      await vi.waitFor(() => {
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });
      signal.abort(new DirectorTurnControllerError("读取超时"));
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      pending.resolve(
        resource === "history"
          ? pageResponse(complete)
          : success({
              id: projectId,
              title: "航海",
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
            })
      );
      await expect(reading).rejects.toBeInstanceOf(DirectorTurnControllerError);
      expect(client.getQueryData(key)).toEqual(original);
    }
  );

  it("项目读取失败会触发挂载中的工作台查询重试，失败向视图暴露并可恢复", async () => {
    const key = qk.project(projectId);
    const project = {
      id: projectId,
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
    };
    client.setQueryData(key, project);
    let available = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          available
            ? success({ ...project, status: "OUTLINE" })
            : Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
        )
      )
    );
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    await act(async () => {
      await expect(
        createDirectorTurnPorts(client, projectId).readProject?.({
          signal: new AbortController().signal,
          traceId
        })
      ).rejects.toThrow();
    });
    await waitFor(() => {
      expect(view.result.current.isError).toBe(true);
      expect(view.result.current.project).toBeNull();
    });
    available = true;
    await act(async () => {
      await view.result.current.refetch();
    });
    await waitFor(() => {
      expect(view.result.current.project?.status).toBe("OUTLINE");
    });
  });

  it("最后订阅卸载而取消项目重读时，保留未确认标志直到重新挂载后的真实 GET 成功", async () => {
    const project = {
      id: projectId,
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
    };
    const oldRead = controlled<Response>();
    const newRead = controlled<Response>();
    const fetch = vi.fn().mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    vi.stubGlobal("fetch", fetch);
    const key = qk.project(projectId);
    client.setQueryData(key, project);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    act(() => {
      markProjectReconciliation(client, projectId, new Error("阶段未确认"));
    });
    await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
    const refreshing = view.result.current.refetch();
    try {
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      view.unmount();
      await refreshing;
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      const remounted = renderHook(() => useProjectDetail(projectId), { wrapper });
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(2);
      });
      expect(remounted.result.current.project).toBeNull();
      expect(remounted.result.current.isError).toBe(true);
      await act(async () => {
        newRead.resolve(success({ ...project, status: "OUTLINE" }));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(remounted.result.current.project?.status).toBe("OUTLINE");
      });
      oldRead.resolve(success(project));
      await Promise.resolve();
      expect(client.getQueryData(key)).toMatchObject({ status: "OUTLINE" });
      remounted.unmount();
    } finally {
      oldRead.resolve(success(project));
      newRead.resolve(success({ ...project, status: "OUTLINE" }));
    }
  });

  it("Director 项目读取失败后的自动恢复被取消时仍保留失败和未确认状态", async () => {
    const project = {
      id: projectId,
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
    };
    const pending = controlled<Response>();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
      )
      .mockReturnValueOnce(pending.promise);
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(qk.project(projectId), project);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const reading = createDirectorTurnPorts(client, projectId).readProject?.({
      signal: new AbortController().signal,
      traceId
    });
    const result = expect(reading).rejects.toMatchObject({ errorCode: "project.not_found" });
    try {
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(2);
      });
      view.unmount();
      await result;
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      expect(client.getQueryData(qk.project(projectId))).toEqual(project);
    } finally {
      pending.resolve(success({ ...project, status: "OUTLINE" }));
    }
  });

  it("Director 直接读取项目提交后被同步覆盖时，重新读取后才完成交接", async () => {
    const project = {
      id: projectId,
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
    };
    const key = qk.project(projectId);
    client.setQueryData(key, project);
    markProjectReconciliation(client, projectId, new Error("阶段未确认"));
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(success({ ...project, status: "OUTLINE" }))
      .mockResolvedValueOnce(success({ ...project, status: "WRITING" }));
    vi.stubGlobal("fetch", fetch);
    let overwritten = false;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        !overwritten &&
        event.query.queryHash === client.defaultQueryOptions({ queryKey: key }).queryHash &&
        event.type === "updated" &&
        event.action.type === "success" &&
        event.action.manual
      ) {
        overwritten = true;
        client.setQueryData(key, project);
      }
    });
    try {
      await createDirectorTurnPorts(client, projectId).readProject?.({
        signal: new AbortController().signal,
        traceId
      });
      expect(overwritten).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(key)).toMatchObject({ status: "WRITING" });
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it("Director 直接读取历史提交后被同步覆盖时，重新交接分页并保留消息证据", async () => {
    const key = qk.directorMessages(projectId);
    const stale = { pages: [empty], pageParams: [null] };
    client.setQueryData(key, stale);
    const ports = createDirectorTurnPorts(client, projectId);
    ports.retainHistory?.([user, reply]);
    const fetch = vi.fn(() => Promise.resolve(pageResponse(complete)));
    vi.stubGlobal("fetch", fetch);
    let overwritten = false;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        !overwritten &&
        event.query.queryHash === client.defaultQueryOptions({ queryKey: key }).queryHash &&
        event.type === "updated" &&
        event.action.type === "success" &&
        event.action.manual
      ) {
        overwritten = true;
        client.setQueryData(key, stale);
      }
    });
    try {
      await ports.readHistory({ signal: new AbortController().signal, traceId });
      expect(overwritten).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(key)).toEqual({ pages: [complete], pageParams: [null] });
      expect(client.getQueryData(qk.directorMessageEvidence(projectId))).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it("Director 项目提交通知中接手的共享读取完成后，必须再次读取才能确认阶段", async () => {
    const project = {
      id: projectId,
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
    };
    const key = qk.project(projectId);
    const pending = controlled<typeof project>();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(success({ ...project, status: "OUTLINE" }))
      .mockResolvedValueOnce(success({ ...project, status: "WRITING" }));
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(key, project);
    markProjectReconciliation(client, projectId, new Error("阶段未确认"));
    let shared: Promise<unknown> | undefined;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        !shared &&
        event.query.queryHash === client.defaultQueryOptions({ queryKey: key }).queryHash &&
        event.type === "updated" &&
        event.action.type === "success" &&
        event.action.manual
      ) {
        shared = client.query({ queryKey: key, queryFn: () => pending.promise, staleTime: 0 });
      }
    });
    const reading = createDirectorTurnPorts(client, projectId).readProject?.({
      signal: new AbortController().signal,
      traceId
    });
    try {
      await waitFor(() => {
        expect(shared).toBeDefined();
      });
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      pending.resolve(project);
      await shared;
      await reading;
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(key)).toMatchObject({ status: "WRITING" });
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeNull();
    } finally {
      pending.resolve(project);
      unsubscribe();
    }
  });

  it("在途刷新期间手工写入缓存再取消，不能把缓存写入当成有效项目读取", async () => {
    const key = qk.project(projectId);
    const project = { id: projectId, status: "INSPIRATION" };
    const pending = controlled<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => pending.promise)
    );
    client.setQueryData(key, project);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    act(() => {
      markProjectReconciliation(client, projectId, new Error("阶段未确认"));
    });
    const refreshing = view.result.current.refetch();
    try {
      await waitFor(() => {
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });
      await act(async () => {
        client.setQueryData(key, { ...project, status: "OUTLINE" });
        await client.cancelQueries({ queryKey: key, exact: true });
        await refreshing;
      });
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      expect(view.result.current.project).toBeNull();
      expect(view.result.current.isError).toBe(true);
    } finally {
      pending.resolve(success(project));
    }
  });

  it("成功通知内被其他写者覆盖的数据不能清除项目未确认标志", async () => {
    const project = {
      id: projectId,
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
    };
    const key = qk.project(projectId);
    client.setQueryData(key, project);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(success({ ...project, status: "OUTLINE" })))
    );
    let overwritten = false;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        !overwritten &&
        event.query.queryHash === client.defaultQueryOptions({ queryKey: key }).queryHash &&
        event.type === "updated" &&
        event.action.type === "success" &&
        !event.action.manual
      ) {
        overwritten = true;
        client.setQueryData(key, project);
      }
    });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    try {
      act(() => {
        markProjectReconciliation(client, projectId, new Error("阶段未确认"));
      });
      await act(async () => {
        await view.result.current.refetch();
      });
      expect(overwritten).toBe(true);
      expect(client.getQueryData(key)).toMatchObject({ status: "INSPIRATION" });
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      expect(view.result.current.project).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it("旧项目成功通知内启动的新读不能借用旧通知清除新标志", async () => {
    const project = {
      id: projectId,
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
    };
    const key = qk.project(projectId);
    const later = controlled<Response>();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(success({ ...project, status: "OUTLINE" }))
      .mockReturnValueOnce(later.promise);
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(key, project);
    let restarted = false;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        !restarted &&
        event.query.queryHash === client.defaultQueryOptions({ queryKey: key }).queryHash &&
        event.type === "updated" &&
        event.action.type === "success" &&
        !event.action.manual
      ) {
        restarted = true;
        markProjectReconciliation(client, projectId, new Error("较新的阶段未确认"));
        void client.invalidateQueries({ queryKey: key, exact: true }).catch(() => undefined);
      }
    });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    try {
      act(() => {
        markProjectReconciliation(client, projectId, new Error("第一次未确认"));
      });
      const first = view.result.current.refetch();
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(2);
      });
      expect(restarted).toBe(true);
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      expect(view.result.current.project).toBeNull();
      await act(async () => {
        later.resolve(success({ ...project, status: "WRITING" }));
        await first;
      });
      await waitFor(() => {
        expect(view.result.current.project?.status).toBe("WRITING");
      });
    } finally {
      later.resolve(success({ ...project, status: "WRITING" }));
      unsubscribe();
    }
  });

  it("不取消旧项目读取的显式刷新必须等待旧读后再读取，才能清除新标志", async () => {
    const project = {
      id: projectId,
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
    };
    const oldRead = controlled<Response>();
    const newRead = controlled<Response>();
    const fetch = vi.fn().mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(qk.project(projectId), project);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const old = view.result.current.refetch();
    try {
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      act(() => {
        markProjectReconciliation(client, projectId, new Error("较新标志"));
      });
      const next = view.result.current.refetch({ cancelRefetch: false });
      await act(async () => {
        oldRead.resolve(success(project));
        await old;
      });
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(2);
      });
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      await act(async () => {
        newRead.resolve(success({ ...project, status: "OUTLINE" }));
        await next;
      });
      await waitFor(() => {
        expect(view.result.current.project?.status).toBe("OUTLINE");
      });
    } finally {
      oldRead.resolve(success(project));
      newRead.resolve(success({ ...project, status: "OUTLINE" }));
    }
  });

  it("项目读取超时后工作台隐藏旧阶段，手动重读后迟到结果不能恢复旧状态", async () => {
    const project = {
      id: projectId,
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
    };
    client.setQueryData(qk.project(projectId), project);
    const pending = controlled<Response>();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(success({ ...project, status: "OUTLINE" }));
    vi.stubGlobal("fetch", fetch);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const signal = new AbortController();
    const reading = createDirectorTurnPorts(client, projectId).readProject?.({
      signal: signal.signal,
      traceId
    });
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    act(() => {
      signal.abort(new DirectorTurnControllerError("项目刷新超时"));
    });
    await waitFor(() => {
      expect(view.result.current.isError).toBe(true);
      expect(view.result.current.project).toBeNull();
    });
    await act(async () => {
      await view.result.current.refetch();
    });
    await waitFor(() => {
      expect(view.result.current.project?.status).toBe("OUTLINE");
    });
    pending.resolve(success(project));
    await expect(reading).rejects.toBeInstanceOf(DirectorTurnControllerError);
    expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeNull();
    expect(client.getQueryData(qk.project(projectId))).toMatchObject({ status: "OUTLINE" });
  });

  it("较早的项目刷新结果不能清除在途时新产生的未确认标志", async () => {
    const project = {
      id: projectId,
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
    };
    client.setQueryData(qk.project(projectId), project);
    markProjectReconciliation(client, projectId, new Error("第一次失败"));
    const pending = controlled<Response>();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(success({ ...project, status: "OUTLINE" }));
    vi.stubGlobal("fetch", fetch);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const first = view.result.current.refetch();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    act(() => {
      markProjectReconciliation(client, projectId, new Error("更新的失败"));
      pending.resolve(success(project));
    });
    await act(async () => {
      await first;
    });
    await waitFor(() => {
      expect(view.result.current.project).toBeNull();
      expect(view.result.current.error?.message).toBe("更新的失败");
    });
    await act(async () => {
      await view.result.current.refetch();
    });
    await waitFor(() => {
      expect(view.result.current.project?.status).toBe("OUTLINE");
    });
  });

  it("挂载中移除项目未确认标志条目后，新标志仍能阻止展示旧阶段", async () => {
    const project = { id: projectId, status: "INSPIRATION" };
    client.setQueryData(qk.project(projectId), project);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    expect(view.result.current.project).toEqual(project);
    await act(async () => {
      client.removeQueries({ queryKey: qk.projectReconciliation(projectId), exact: true });
      markProjectReconciliation(client, projectId, new Error("项目阶段未知"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.project).toBeNull();
      expect(view.result.current.error?.message).toBe("项目阶段未知");
    });
  });

  it("session 轮换时等待旧项目共享 GET 的刷新命令不能重建旧缓存", async () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const retired = owner.getSnapshot().client;
    const key = qk.project(projectId);
    retired.setQueryData(key, { id: projectId, status: "INSPIRATION" });
    const pending = controlled<unknown>();
    const old = retired.query({ queryKey: key, queryFn: () => pending.promise, staleTime: 0 });
    void old.catch(() => undefined);
    markProjectReconciliation(retired, projectId, new Error("项目未确认"));
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client: retired }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const refreshing = view.result.current.refetch({ cancelRefetch: false });
    const result = expect(refreshing).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).not.toHaveBeenCalled();
    act(() => {
      owner.rotateSession();
    });
    await result;
    expect(fetch).not.toHaveBeenCalled();
    expect(retired.getQueryData(key)).toBeUndefined();
    expect(retired.getQueryCache().getAll()).toEqual([]);
    pending.resolve({ id: projectId, status: "INSPIRATION" });
    await Promise.resolve();
    expect(retired.getQueryData(key)).toBeUndefined();
    owner.getSnapshot().client.clear();
  });

  it("本地证据 observer 的同步接手通知中轮换 session，不重建条目或遗留订阅", () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const retired = owner.getSnapshot().client;
    const key = qk.projectReconciliation(projectId);
    const hash = retired.defaultQueryOptions({ queryKey: key }).queryHash;
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client: retired }, children);
    const view = renderHook(() => useLocalQueryValue(key, null), { wrapper });
    let rotated = false;
    const unsubscribe = retired.getQueryCache().subscribe((event) => {
      if (!rotated && event.type === "observerAdded" && event.query.queryHash === hash) {
        rotated = true;
        owner.rotateSession();
      }
    });
    act(() => {
      markProjectReconciliation(retired, projectId, new Error("未确认"));
    });
    expect(rotated).toBe(true);
    expect(retired.getQueryCache().getAll()).toEqual([]);
    view.unmount();
    unsubscribe();
    owner.getSnapshot().client.clear();
  });

  it("本地缓存接手通知中被同步移除并重建时，订阅转移到新的条目", async () => {
    const key = qk.projectReconciliation(projectId);
    const hash = client.defaultQueryOptions({ queryKey: key }).queryHash;
    client.setQueryData(qk.project(projectId), { id: projectId, status: "INSPIRATION" });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    let replaced = false;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (!replaced && event.type === "observerAdded" && event.query.queryHash === hash) {
        replaced = true;
        client.removeQueries({ queryKey: key, exact: true });
        markProjectReconciliation(client, projectId, new Error("新条目的故障"));
      }
    });
    await act(async () => {
      markProjectReconciliation(client, projectId, new Error("旧条目的故障"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.project).toBeNull();
      expect(view.result.current.error?.message).toBe("新条目的故障");
      expect(client.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(1);
    });
    expect(replaced).toBe(true);
    unsubscribe();
  });

  it("本地 observer 登记通知抛错后释放资源，下一次写入可重新接手", async () => {
    const key = qk.projectReconciliation(projectId);
    const hash = client.defaultQueryOptions({ queryKey: key }).queryHash;
    client.setQueryData(qk.project(projectId), { id: projectId, status: "INSPIRATION" });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type === "observerAdded" && event.query.queryHash === hash) throw new Error("通知失败");
    });
    expect(() => {
      markProjectReconciliation(client, projectId, new Error("首次"));
    }).toThrow("通知失败");
    expect(client.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(0);
    unsubscribe();
    await act(async () => {
      markProjectReconciliation(client, projectId, new Error("恢复后"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.error?.message).toBe("恢复后");
      expect(client.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(1);
    });
  });

  it("项目旧共享 GET 先完成后才重读阶段，不把旧结果当作失败恢复", async () => {
    const project = {
      id: projectId,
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
    };
    const key = qk.project(projectId);
    client.setQueryData(key, project);
    const old = controlled<typeof project>();
    const oldRead = client.query({ queryKey: key, queryFn: () => old.promise, staleTime: 0 });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
      )
      .mockResolvedValue(success({ ...project, status: "OUTLINE" }));
    vi.stubGlobal("fetch", fetch);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const reading = createDirectorTurnPorts(client, projectId).readProject?.({
      signal: new AbortController().signal,
      traceId
    });
    await waitFor(() => {
      expect(view.result.current.isError).toBe(true);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      old.resolve(project);
      await oldRead;
      await reading;
    });
    await waitFor(() => {
      expect(view.result.current.project?.status).toBe("OUTLINE");
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("工作台实际渲染未确认错误及恢复按钮，恢复后才重新发布项目阶段", async () => {
    const project = {
      id: projectId,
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
    };
    client.setQueryData(qk.project(projectId), project);
    let available = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          available
            ? success({ ...project, status: "OUTLINE" })
            : Response.json(
                { error_code: "system.dependency_unavailable", params: {}, ...meta },
                { status: 503 }
              )
        )
      )
    );
    function Harness(): ReactElement {
      const query = useProjectDetail(projectId);
      return createElement(WorkspaceProjectBoundary, {
        projectId,
        pathname: `/projects/${projectId}/inspiration`,
        sidebarCollapsed: false,
        onToggleSidebar: () => undefined,
        onBackToProjects: () => undefined,
        query,
        children: createElement("p", {}, "业务内容")
      });
    }
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    render(createElement(Harness), { wrapper });
    expect(screen.getByText("业务内容")).toBeVisible();
    await act(async () => {
      await expect(
        createDirectorTurnPorts(client, projectId).readProject?.({
          signal: new AbortController().signal,
          traceId
        })
      ).rejects.toThrow();
    });
    await waitFor(() => expect(screen.getByText("项目工作台加载失败")).toBeVisible());
    expect(screen.queryByText("业务内容")).not.toBeInTheDocument();
    available = true;
    await userEvent.setup().click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() => expect(screen.getByText("业务内容")).toBeVisible());
    expect(client.getQueryData(qk.project(projectId))).toMatchObject({ status: "OUTLINE" });
  });

  it("离线时立即执行并可见失败；卸载后重连不补发旧操作", async () => {
    onlineManager.setOnline(false);
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        calls.push(path);
        return path === "/api/auth/csrf"
          ? Promise.resolve(success({ csrf_token: "csrf-token" }))
          : Promise.reject(new TypeError("离线"));
      })
    );
    const controller = createController();
    await controller.send("海边");
    await vi.waitFor(() => {
      expect(calls).toHaveLength(3);
    });
    expect(controller.getSnapshot().reconciling).toBe(true);
    await controller.dispose();
    onlineManager.setOnline(true);
    await Promise.resolve();
    expect(calls).toHaveLength(3);
  });

  it("已加载多页时沿新游标重建同样深度，完整校验后一次提交", async () => {
    const key = qk.directorMessages(projectId);
    const oldFirst = { ...empty, next_cursor: "old" };
    const oldLast = { ...empty, cursor: "old" };
    client.setQueryData(key, { pages: [oldFirst, oldLast], pageParams: [null, "old"] });
    const paths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        paths.push(input);
        return Promise.resolve(
          pageResponse(
            input.includes("cursor=")
              ? { items: [user], cursor: "fresh", next_cursor: null }
              : { items: [reply], cursor: null, next_cursor: "fresh" }
          )
        );
      })
    );
    const result = await createDirectorTurnPorts(client, projectId).readHistory({
      signal: new AbortController().signal,
      traceId
    });
    expect(result.messages).toEqual([user, reply]);
    expect(paths).toEqual([
      `/api/v1/projects/${projectId}/director/messages?limit=50`,
      `/api/v1/projects/${projectId}/director/messages?limit=50&cursor=fresh`
    ]);
    expect(client.getQueryData(key)).toMatchObject({ pageParams: [null, "fresh"] });
  });

  it("新分页回环失败时保留已有缓存", async () => {
    const key = qk.directorMessages(projectId);
    const prior = {
      pages: [
        { ...empty, next_cursor: "old" },
        { ...empty, cursor: "old", next_cursor: "older" },
        { ...empty, cursor: "older" }
      ],
      pageParams: [null, "old", "older"]
    };
    client.setQueryData(key, prior);
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        const page = input.includes("cursor=B")
          ? { items: [user], cursor: "B", next_cursor: "A" }
          : input.includes("cursor=A")
            ? { items: [user], cursor: "A", next_cursor: "B" }
            : { items: [user], cursor: null, next_cursor: "A" };
        return Promise.resolve(pageResponse(page));
      })
    );
    await expect(
      createDirectorTurnPorts(client, projectId).readHistory({
        signal: new AbortController().signal,
        traceId
      })
    ).rejects.toMatchObject({ reason: "invalid_page_chain" });
    expect(client.getQueryData(key)).toEqual(prior);
  });

  it("GET 等待期间缓存被其他写者更新时不覆盖该写入", async () => {
    const pending = controlled<Response>();
    const refreshed = controlled<Response>();
    const key = qk.directorMessages(projectId);
    client.setQueryData(key, { pages: [empty], pageParams: [null] });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockReturnValueOnce(pending.promise).mockReturnValueOnce(refreshed.promise)
    );
    const reading = createDirectorTurnPorts(client, projectId).readHistory({
      signal: new AbortController().signal,
      traceId
    });
    await vi.waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });
    const concurrent = { pages: [{ ...empty, items: [user] }], pageParams: [null] };
    client.setQueryData(key, concurrent);
    pending.resolve(pageResponse(complete));
    await vi.waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });
    expect(client.getQueryData(key)).toEqual(concurrent);
    refreshed.resolve(pageResponse(complete));
    await reading;
    expect(client.getQueryData(key)).toEqual({ pages: [complete], pageParams: [null] });
  });

  it("持续并发写入时最多重读一次并报告冲突，不形成微任务无限请求", async () => {
    const key = qk.directorMessages(projectId);
    client.setQueryData(key, { pages: [empty], pageParams: [null] });
    const fetch = vi.fn(() => Promise.resolve(pageResponse(complete)));
    vi.stubGlobal("fetch", fetch);
    let writes = 0;
    await expect(
      createDirectorTurnPorts(client, projectId).readHistory({
        signal: new AbortController().signal,
        traceId,
        observe: () => {
          writes++;
          client.setQueryData(key, {
            pages: [{ ...empty, items: writes % 2 ? [user] : [] }],
            pageParams: [null]
          });
        }
      })
    ).rejects.toMatchObject({ name: "DirectorTurnCacheConflictError", resource: "history" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("共享旧 GET 未完成时先观察到消息对，旧请求提交后再以同 trace 读取并更新缓存", async () => {
    const key = qk.directorMessages(projectId);
    const prior = { pages: [empty], pageParams: [null] };
    const shared = controlled<typeof prior>();
    client.setQueryData(key, prior);
    const oldFetch = client.query({ queryKey: key, queryFn: () => shared.promise, staleTime: 0 });
    const fetch = vi.fn(() => Promise.resolve(pageResponse(complete)));
    vi.stubGlobal("fetch", fetch);
    const observed = vi.fn();
    const reading = createDirectorTurnPorts(client, projectId).readHistory({
      signal: new AbortController().signal,
      traceId,
      observe: observed
    });
    await vi.waitFor(() => {
      expect(observed).toHaveBeenCalledTimes(1);
    });
    expect(observed.mock.calls[0]?.[0]).toMatchObject({ messages: [user, reply] });
    expect(client.getQueryData(key)).toEqual(prior);
    shared.resolve({ pages: [{ ...empty, items: [user] }], pageParams: [null] });
    await oldFetch;
    await reading;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(key)).toEqual({ pages: [complete], pageParams: [null] });
  });

  it("挂载历史首屏 GET 在途时不取消共享请求，完成后重读并让视图收到新对", async () => {
    const old = controlled<Response>();
    let reads = 0;
    let oldSignal: AbortSignal | null | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") return Promise.resolve(success(syncResponse));
        if (++reads === 1) {
          oldSignal = init.signal;
          return old.promise;
        }
        return Promise.resolve(pageResponse(complete));
      })
    );
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    await waitFor(() => {
      expect(reads).toBe(1);
    });
    const controller = createController();
    const sending = controller.send("海边");
    await waitFor(() => {
      expect(controller.getSnapshot()).toMatchObject({ turn: { status: "succeeded" }, busy: true });
      expect(reads).toBe(2);
    });
    expect(oldSignal?.aborted).toBe(false);
    await act(async () => {
      old.resolve(pageResponse(empty));
      await sending;
    });
    await waitFor(() => {
      expect(view.result.current.history?.messages).toEqual([user, reply]);
    });
    expect(reads).toBe(3);
    expect(oldSignal?.aborted).toBe(false);
  });

  it("session 轮换在同栈阻止旧 controller 启动请求或重建缓存", async () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const retired = owner.getSnapshot().client;
    const controller = createDirectorTurnController({ ports: createDirectorTurnPorts(retired, projectId) });
    controllers.push(controller);
    const fetch = vi.fn(() => Promise.resolve(success({ csrf_token: "csrf-token" })));
    vi.stubGlobal("fetch", fetch);
    const sending = controller.send("海边");
    owner.rotateSession();
    await sending;
    expect(fetch).not.toHaveBeenCalled();
    expect(retired.getQueryData(qk.directorMessages(projectId))).toBeUndefined();
    owner.getSnapshot().client.clear();
  });

  it("session 轮换立即中止旧在途 POST，迟到回包不能发 GET 或回填缓存", async () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const retired = owner.getSnapshot().client;
    const controller = createDirectorTurnController({ ports: createDirectorTurnPorts(retired, projectId) });
    controllers.push(controller);
    const pending = controlled<Response>();
    const calls: { path: string; signal: AbortSignal | null | undefined }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        calls.push({ path, signal: init.signal });
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        return pending.promise;
      })
    );
    const sending = controller.send("海边");
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    const oldSignal = calls[1]?.signal;
    expect(oldSignal?.aborted).toBe(false);
    owner.rotateSession();
    expect(oldSignal?.aborted).toBe(true);
    await sending;
    pending.resolve(success(syncResponse));
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    expect(retired.getQueryData(qk.directorMessages(projectId))).toBeUndefined();
    owner.getSnapshot().client.clear();
  });
});
