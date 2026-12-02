// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实 QueryClient、历史 hook 与受控 HTTP 验证 Director 发送及缓存对账接线。
 */

import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement, useEffect, type PropsWithChildren, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { useLocalQueryValue } from "../../apps/web/src/api/use-local-query-value.ts";
import { sendDirectorMessage, type DirectorHistoryPage } from "../../apps/web/src/features/director/api.ts";
import { selectDirectorStageReadiness } from "../../apps/web/src/features/director/chat-model.ts";
import { DirectorHistory } from "../../apps/web/src/features/director/history.ts";
import {
  createDirectorTurnController,
  DirectorTurnControllerError,
  EMPTY_DIRECTOR_TURN_SNAPSHOT,
  type DirectorTurnController
} from "../../apps/web/src/features/director/turn-controller.ts";
import {
  reduceDirectorTurn,
  startDirectorTurn
} from "../../apps/web/src/features/director/turn-reconciler.ts";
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
const inspirationProject = {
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
  it.each(["正常提交", "提交时同步覆盖"] as const)(
    "历史视图独立重读（%s）也更新保留的未知 turn",
    async (mode) => {
      const pendingPost = controlled<Response>();
      let writes = 0;
      const sent: RequestInit[] = [];
      let committed = false;
      let overwrite = false;
      let overwritten = false;
      const historyKey = qk.directorMessages(projectId);
      const hash = client.defaultQueryOptions({ queryKey: historyKey }).queryHash;
      const unsubscribe = client.getQueryCache().subscribe((event) => {
        if (
          overwrite &&
          event.query.queryHash === hash &&
          event.type === "updated" &&
          event.action.type === "success" &&
          !event.action.manual
        ) {
          overwrite = false;
          overwritten = true;
          client.setQueryData(historyKey, { pages: [empty], pageParams: [null] });
        }
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string, init: RequestInit) => {
          if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
          if (init.method === "POST") {
            sent.push(init);
            if (++writes === 1) return pendingPost.promise;
            return Promise.resolve(
              Response.json(
                { error_code: "director.message_id_conflict", params: {}, ...meta },
                { status: 409 }
              )
            );
          }
          return Promise.resolve(pageResponse(committed ? complete : empty));
        })
      );
      const first = createController();
      const sending = first.send("海边");
      try {
        await waitFor(() => {
          expect(writes).toBe(1);
        });
        await first.dispose();
        await sending;
        const resumed = createDirectorTurnController({
          ports: createDirectorTurnPorts(client, projectId),
          createMessageId: () => id(3),
          createKey: () => parseIdempotencyKey(`director.message.create:${id(101)}`),
          createTraceId: () => traceId
        });
        controllers.push(resumed);
        await resumed.startNewTurn("新消息");
        expect(resumed.getSnapshot().error).toMatchObject({ errorCode: "director.message_id_conflict" });
        expect(resumed.getSnapshot().turn?.status).toBe("failed_final");
        expect(resumed.getSnapshot().retainedTurns[0]?.turn.status).toBe("outcome_unknown");
        await client.query({
          queryKey: qk.directorMessages(id(51)),
          queryFn: () => Promise.resolve({ pages: [complete], pageParams: [null] })
        });
        expect(resumed.getSnapshot().retainedTurns[0]?.turn.view.kind).toBe("optimistic");
        const wrapper = ({ children }: PropsWithChildren): ReactElement =>
          createElement(QueryClientProvider, { client }, children);
        const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
        act(() => {
          client.setQueryData(qk.directorMessages(projectId), { pages: [complete], pageParams: [null] });
        });
        expect(resumed.getSnapshot().retainedTurns[0]?.turn.view.kind).toBe("optimistic");
        committed = true;
        overwrite = mode === "提交时同步覆盖";
        await act(async () => {
          await view.result.current.refetch();
        });
        expect(overwritten).toBe(mode === "提交时同步覆盖");
        expect(resumed.getSnapshot().retainedTurns[0]?.turn).toMatchObject({
          view: { kind: "paired", user, reply },
          settlement: null
        });
        const oldKey = resumed.getSnapshot().retainedTurns[0]?.turn.intent.key;
        if (!oldKey) throw new Error("旧 turn 身份缺失");
        await resumed.dispose();
        expect(client.getQueryState(qk.directorMessages(projectId))?.isInvalidated).toBe(true);
        view.unmount();
        const restored = createController();
        expect(restored.getSnapshot().retainedTurns[0]?.turn).toMatchObject({
          intent: { key: oldKey },
          view: { kind: "paired" },
          settlement: null
        });
        await restored.continueReconciliation(oldKey);
        await waitFor(() => {
          expect(restored.getSnapshot().turn).toMatchObject({
            intent: { key: oldKey },
            settlement: { reason: "director.message_id_conflict" }
          });
        });
        expect(writes).toBe(3);
        expect(sent[2]?.body).toBe(sent[0]?.body);
        expect(new Headers(sent[2]?.headers).get("Idempotency-Key")).toBe(oldKey);
        expect(new Headers(sent[2]?.headers).get("X-Trace-Id")).toBe(
          new Headers(sent[0]?.headers).get("X-Trace-Id")
        );
      } finally {
        unsubscribe();
        pendingPost.resolve(success(syncResponse));
      }
    }
  );

  it("所选旧 key 重放中卸载后，重挂载仍须显式继续同一身份", async () => {
    const firstPost = controlled<Response>();
    const replayPost = controlled<Response>();
    const writes: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method !== "POST") return Promise.resolve(pageResponse(empty));
        writes.push(init);
        if (writes.length === 1) return firstPost.promise;
        if (writes.length === 2)
          return Promise.resolve(
            Response.json(
              { error_code: "director.message_id_conflict", params: {}, ...meta },
              { status: 409 }
            )
          );
        return writes.length === 3 ? replayPost.promise : Promise.resolve(success(syncResponse));
      })
    );
    const first = createController();
    const sending = first.send("海边");
    try {
      await waitFor(() => {
        expect(writes).toHaveLength(1);
      });
      await first.dispose();
      await sending;
      const resumed = createDirectorTurnController({
        ports: createDirectorTurnPorts(client, projectId),
        createMessageId: () => id(3),
        createKey: () => parseIdempotencyKey(`director.message.create:${id(101)}`),
        createTraceId: () => traceId
      });
      controllers.push(resumed);
      await resumed.startNewTurn("新消息");
      const oldKey = resumed.getSnapshot().retainedTurns[0]?.turn.intent.key;
      if (!oldKey) throw new Error("旧 turn 身份缺失");
      await resumed.continueReconciliation(oldKey);
      await waitFor(() => {
        expect(writes).toHaveLength(3);
      });
      await resumed.dispose();
      expect(writes[2]?.signal?.aborted).toBe(true);
      const restored = createController();
      expect(restored.getSnapshot().turn).toMatchObject({
        status: "outcome_unknown",
        intent: { key: oldKey, body: { client_message_id: user.id } }
      });
      await Promise.resolve();
      expect(writes).toHaveLength(3);
      await restored.continueReconciliation(oldKey);
      await waitFor(() => {
        expect(restored.getSnapshot().turn).toMatchObject({
          status: "succeeded",
          settlement: { type: "sync_response" }
        });
      });
      expect(writes).toHaveLength(4);
      expect(writes[3]?.body).toBe(writes[0]?.body);
      expect(new Headers(writes[3]?.headers).get("Idempotency-Key")).toBe(oldKey);
      expect(new Headers(writes[3]?.headers).get("X-Trace-Id")).toBe(traceId);
    } finally {
      firstPost.resolve(success(syncResponse));
      replayPost.resolve(success(syncResponse));
    }
  });

  it("发送中卸载后重新挂载，保留未知身份并在服务端迟到提交后恢复", async () => {
    const pendingPost = controlled<Response>();
    const writes: RequestInit[] = [];
    let committed = false;
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes.push(init);
          return pendingPost.promise;
        }
        reads++;
        return Promise.resolve(pageResponse(committed ? complete : empty));
      })
    );
    const key = qk.directorMessages(projectId);
    client.setQueryData(key, { pages: [empty], pageParams: [null] });
    const first = createController();
    const sending = first.send("海边");
    try {
      await waitFor(() => {
        expect(writes).toHaveLength(1);
      });
      expect(first.getSnapshot().activeRequest).toBe("post");
      const intent = first.getSnapshot().turn?.intent;
      await first.dispose();
      await sending;
      expect(writes[0]?.signal?.aborted).toBe(true);
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);

      const wrapper = ({ children }: PropsWithChildren): ReactElement =>
        createElement(QueryClientProvider, { client }, children);
      const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
      await waitFor(() => {
        expect(reads).toBe(1);
      });
      expect(view.result.current.history?.messages).toEqual([]);
      const resumed = createController();
      expect(resumed.getSnapshot().turn).toMatchObject({ intent, status: "outcome_unknown" });
      expect(resumed.getSnapshot().activeRequest).toBeNull();
      expect(() => resumed.send("不能丢失旧身份")).toThrow(DirectorTurnControllerError);

      // 首次重挂载读早于服务端提交，不能把空历史当作旧操作已完成。
      committed = true;
      await resumed.continueReconciliation();
      await waitFor(() => {
        expect(resumed.getSnapshot().turn?.status).toBe("succeeded");
      });
      await waitFor(() => {
        expect(view.result.current.history?.messages).toEqual([user, reply]);
      });
      await resumed.dispose();
      expect(client.getQueryData(qk.directorPendingTurn(projectId))).toMatchObject({
        turn: { status: "succeeded", view: { kind: "paired" }, settlement: null }
      });
      expect(writes).toHaveLength(1);
      view.unmount();
    } finally {
      pendingPost.resolve(success(syncResponse));
    }
  });

  it("同项目新视图先接手时，旧视图释放不能取消共享发送", async () => {
    const pending = controlled<Response>();
    const writes: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes.push(init);
          return pending.promise;
        }
        return Promise.resolve(pageResponse(complete));
      })
    );
    const first = createController();
    const sending = first.send("海边");
    try {
      await waitFor(() => {
        expect(writes).toHaveLength(1);
      });
      const second = createController();
      expect(second.getSnapshot().turn?.intent).toEqual(first.getSnapshot().turn?.intent);
      const oldListener = vi.fn();
      first.subscribe(oldListener);
      await first.dispose();
      const oldCalls = oldListener.mock.calls.length;
      expect(writes[0]?.signal?.aborted).toBe(false);
      pending.resolve(success(syncResponse));
      await sending;
      await waitFor(() => {
        expect(second.getSnapshot().turn?.status).toBe("succeeded");
      });
      expect(oldListener).toHaveBeenCalledTimes(oldCalls);
      expect(writes).toHaveLength(1);
    } finally {
      pending.resolve(success(syncResponse));
    }
  });

  it("发送中卸载后，较早的共享历史 GET 不能把旧缓存恢复成新鲜状态", async () => {
    const oldRead = controlled<Response>();
    const pendingPost = controlled<Response>();
    let reads = 0;
    let writes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes++;
          return pendingPost.promise;
        }
        reads++;
        return oldRead.promise;
      })
    );
    const key = qk.directorMessages(projectId);
    client.setQueryData(key, { pages: [empty], pageParams: [null] });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    const refreshing = view.result.current.refetch();
    const controller = createController();
    const sending = controller.send("海边");
    try {
      await waitFor(() => {
        expect(reads).toBe(1);
        expect(writes).toBe(1);
      });
      await controller.dispose();
      await sending;
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      await act(async () => {
        oldRead.resolve(pageResponse(empty));
        await refreshing;
      });
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      expect(client.getQueryData(qk.directorPendingTurn(projectId))).toBeTruthy();
      view.unmount();
    } finally {
      oldRead.resolve(pageResponse(empty));
      pendingPost.resolve(success(syncResponse));
    }
  });

  it("旧共享 GET 被接手时，迟到的旧请求不能让新历史再次失效", async () => {
    const oldRead = controlled<Response>();
    const newRead = controlled<Response>();
    const pendingPost = controlled<Response>();
    let reads = 0;
    let writes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes++;
          return pendingPost.promise;
        }
        return ++reads === 1 ? oldRead.promise : newRead.promise;
      })
    );
    const key = qk.directorMessages(projectId);
    client.setQueryData(key, { pages: [empty], pageParams: [null] });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    const refreshing = view.result.current.refetch();
    const controller = createController();
    const sending = controller.send("海边");
    try {
      await waitFor(() => {
        expect(reads).toBe(1);
        expect(writes).toBe(1);
      });
      await controller.dispose();
      await sending;
      const replacement = client.invalidateQueries({ queryKey: key, exact: true });
      await waitFor(() => {
        expect(reads).toBe(2);
      });
      await act(async () => {
        newRead.resolve(pageResponse(complete));
        await replacement;
      });
      oldRead.resolve(pageResponse(empty));
      await refreshing;
      expect(client.getQueryData(key)).toEqual({ pages: [complete], pageParams: [null] });
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
      view.unmount();
    } finally {
      oldRead.resolve(pageResponse(empty));
      newRead.resolve(pageResponse(complete));
      pendingPost.resolve(success(syncResponse));
    }
  });

  it("离开期间不自动续发，重挂载继续对账只重放原身份", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const pending = controlled<Response>();
    const writes: RequestInit[] = [];
    let committed = false;
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes.push(init);
          if (writes.length === 1) return pending.promise;
          return Promise.resolve(
            Response.json(
              { error_code: "request.idempotency_in_progress", params: {}, ...meta },
              { status: 409 }
            )
          );
        }
        reads++;
        return Promise.resolve(pageResponse(committed ? complete : empty));
      })
    );
    const first = createController();
    try {
      const sending = first.send("海边");
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).toHaveLength(1);
      await first.dispose();
      await sending;
      await vi.advanceTimersByTimeAsync(35_000);
      expect(writes).toHaveLength(1);
      expect(reads).toBe(0);
      const resumed = createController();
      expect(resumed.getSnapshot().turn?.status).toBe("outcome_unknown");
      await resumed.continueReconciliation();
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(1);
      expect(writes).toHaveLength(2);
      expect(writes[1]?.body).toBe(writes[0]?.body);
      expect(new Headers(writes[1]?.headers).get("Idempotency-Key")).toBe(
        new Headers(writes[0]?.headers).get("Idempotency-Key")
      );
      expect(new Headers(writes[1]?.headers).get("X-Trace-Id")).toBe(
        new Headers(writes[0]?.headers).get("X-Trace-Id")
      );
      committed = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(resumed.getSnapshot().turn?.status).toBe("succeeded");
      await resumed.dispose();
    } finally {
      pending.resolve(success(syncResponse));
      await first.dispose();
      client.clear();
      vi.useRealTimers();
    }
  });

  it("最后一个视图交接时同步重挂载，新视图接住尚未写入缓存的身份", async () => {
    const pending = controlled<Response>();
    let writes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes++;
          return pending.promise;
        }
        return Promise.resolve(pageResponse(complete));
      })
    );
    const first = createController();
    const sending = first.send("海边");
    let replacement: DirectorTurnController | undefined;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        event.type === "added" &&
        event.query.queryHash ===
          client.defaultQueryOptions({ queryKey: qk.directorPendingTurn(projectId) }).queryHash &&
        !replacement
      )
        replacement = createController();
    });
    try {
      await waitFor(() => {
        expect(writes).toBe(1);
      });
      const intent = first.getSnapshot().turn?.intent;
      await first.dispose();
      await sending;
      expect(replacement?.getSnapshot().turn).toMatchObject({ status: "outcome_unknown", intent });
      await replacement?.continueReconciliation();
      await waitFor(() => {
        expect(replacement?.getSnapshot().turn?.status).toBe("succeeded");
      });
      await replacement?.dispose();
      expect(client.getQueryData(qk.directorPendingTurn(projectId))).toMatchObject({
        turn: { status: "succeeded", view: { kind: "paired" }, settlement: null }
      });
      expect(writes).toBe(1);
    } finally {
      unsubscribe();
      pending.resolve(success(syncResponse));
    }
  });

  it("未结算身份跨普通缓存回收保留，但不串到其他项目", async () => {
    vi.useFakeTimers();
    const pending = controlled<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) =>
        path === "/api/auth/csrf" ? Promise.resolve(success({ csrf_token: "csrf-token" })) : pending.promise
      )
    );
    const first = createController();
    try {
      const sending = first.send("海边");
      await vi.advanceTimersByTimeAsync(0);
      const intent = first.getSnapshot().turn?.intent;
      await first.dispose();
      await sending;
      await vi.advanceTimersByTimeAsync(301_000);
      expect(client.getQueryData(qk.directorPendingTurn(projectId))).toBeTruthy();
      const other = createDirectorTurnController({ ports: createDirectorTurnPorts(client, id(51)) });
      controllers.push(other);
      expect(other.getSnapshot().turn).toBeNull();
      const resumed = createController();
      expect(resumed.getSnapshot().turn).toMatchObject({ status: "outcome_unknown", intent });
      await resumed.dispose();
      await other.dispose();
    } finally {
      pending.resolve(success(syncResponse));
      await first.dispose();
      client.clear();
      vi.useRealTimers();
    }
  });

  it("独立历史视图在分页回收后也能读取已交接回合的消息证据", async () => {
    const defaults = client.getDefaultOptions();
    client.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, gcTime: 40 } });
    let failReads = false;
    let writes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes++;
          return Promise.reject(new TypeError("响应丢失"));
        }
        return failReads
          ? Promise.resolve(
              Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
            )
          : Promise.resolve(pageResponse(complete));
      })
    );
    const first = createController();
    await first.send("海边");
    await waitFor(() => {
      expect(first.getSnapshot().turn?.view.kind).toBe("paired");
      expect(first.getSnapshot().turn?.settlement).toBeNull();
    });
    await first.dispose();
    await waitFor(() => {
      expect(client.getQueryData(qk.directorMessages(projectId))).toBeUndefined();
      expect(client.getQueryData(qk.directorMessageEvidence(projectId))).toBeUndefined();
    });
    expect(client.getQueryData(qk.directorPendingTurn(projectId))).toBeTruthy();
    failReads = true;
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    await waitFor(() => {
      expect(view.result.current.error).not.toBeNull();
      expect(view.result.current.history?.messages).toEqual([user, reply]);
    });
    const otherProject = renderHook(() => useDirectorHistory(id(51)), { wrapper });
    await waitFor(() => {
      expect(otherProject.result.current.error).not.toBeNull();
    });
    expect(otherProject.result.current.history).toBeUndefined();
    expect(writes).toBe(1);
  });

  it("交接快照中的未解析回复也会在历史读取失败后显示", async () => {
    const turn = reduceDirectorTurn(
      startDirectorTurn({
        type: "optimistic_started",
        key: parseIdempotencyKey(`director.message.create:${id(100)}`),
        body: { client_message_id: user.id, content: user.content, response_mode: "sync" }
      }),
      { type: "authoritative_pages_merged", messages: [reply], hasNextPage: true }
    ).state;
    expect(turn.unresolved).toEqual(reply);
    client.setQueryData(qk.directorPendingTurn(projectId), {
      ...EMPTY_DIRECTOR_TURN_SNAPSHOT,
      turn,
      traceId
    });
    let mode: "失败" | "匹配" | "矛盾" = "失败";
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        if (mode === "失败")
          return Promise.resolve(
            Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
          );
        const target = mode === "匹配" ? user : { ...user, task_id: id(99) };
        return Promise.resolve(pageResponse({ ...empty, items: [target] }));
      })
    );
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId), { wrapper });
    await waitFor(() => {
      expect(view.result.current.error).not.toBeNull();
      expect(view.result.current.history?.messages).toEqual([reply]);
    });
    expect(view.result.current.history?.replyTarget(reply.id)).toEqual({
      kind: "unresolved",
      userId: user.id
    });
    mode = "匹配";
    await act(async () => {
      await view.result.current.refetch();
    });
    await waitFor(() => {
      expect(view.result.current.history?.replyTarget(reply.id)).toEqual({ kind: "paired", user });
    });
    mode = "矛盾";
    await act(async () => {
      await view.result.current.refetch();
    });
    await waitFor(() => {
      expect(view.result.current.history).toBeUndefined();
      expect(view.result.current.error).toMatchObject({ reason: "invalid_target" });
    });
  });

  it("身份证据冲突不会因卸载重挂载而解除冻结", async () => {
    let writes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes++;
          return Promise.resolve(
            success({ ...syncResponse, user_message: { ...user, content: "另一条正文" } })
          );
        }
        return Promise.resolve(pageResponse(empty));
      })
    );
    const first = createController();
    await first.send("海边");
    expect(first.getSnapshot().turn?.status).toBe("conflict");
    await first.dispose();
    const resumed = createController();
    expect(resumed.getSnapshot().turn?.status).toBe("conflict");
    expect(() => resumed.send("不能绕过冻结")).toThrow(DirectorTurnControllerError);
    expect(writes).toBe(1);
  });

  it.each(["director.turn_superseded", "project.invalid_transition", "project.not_found"] as const)(
    "%s 拒绝后必须重读项目，不能继续展示旧阶段",
    async (code) => {
      const projectRead = controlled<Response>();
      let projectReads = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string, init: RequestInit) => {
          if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
          if (init.method === "POST")
            return Promise.resolve(
              Response.json(
                { error_code: code, params: {}, ...meta },
                { status: code === "project.not_found" ? 404 : 409 }
              )
            );
          if (path.endsWith("?limit=50")) return Promise.resolve(pageResponse(empty));
          projectReads++;
          return projectRead.promise;
        })
      );
      client.setQueryData(qk.project(projectId), inspirationProject);
      const wrapper = ({ children }: PropsWithChildren): ReactElement =>
        createElement(QueryClientProvider, { client }, children);
      const view = renderHook(() => useProjectDetail(projectId), { wrapper });
      const controller = createController();
      const sending = controller.send("海边");
      try {
        await waitFor(() => {
          expect(projectReads).toBeGreaterThan(0);
        });
        await waitFor(() => {
          expect(view.result.current.project).toBeNull();
        });
        if (code === "project.not_found") {
          projectRead.resolve(Response.json({ error_code: code, params: {}, ...meta }, { status: 404 }));
          await sending;
          await waitFor(() => {
            expect(view.result.current.error).toMatchObject({ errorCode: code });
          });
          expect(view.result.current.project).toBeNull();
        } else {
          projectRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
          await sending;
          await waitFor(() => {
            expect(view.result.current.project?.status).toBe("OUTLINE");
          });
        }
      } finally {
        projectRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
        view.unmount();
      }
    }
  );

  it("项目对账 GET 被卸载中止后保留未确认标志，直到新读取真正提交", async () => {
    const oldRead = controlled<Response>();
    const newRead = controlled<Response>();
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST")
          return Promise.resolve(
            Response.json({ error_code: "director.turn_superseded", params: {}, ...meta }, { status: 409 })
          );
        if (path.endsWith("?limit=50")) return Promise.resolve(pageResponse(empty));
        return ++reads === 1 ? oldRead.promise : newRead.promise;
      })
    );
    const key = qk.project(projectId);
    client.setQueryData(key, inspirationProject);
    const controller = createController();
    const sending = controller.send("海边");
    try {
      await waitFor(() => {
        expect(reads).toBe(1);
      });
      await controller.dispose();
      await sending;
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      const wrapper = ({ children }: PropsWithChildren): ReactElement =>
        createElement(QueryClientProvider, { client }, children);
      const view = renderHook(() => useProjectDetail(projectId), { wrapper });
      await waitFor(() => {
        expect(reads).toBe(2);
      });
      expect(view.result.current.project).toBeNull();
      await act(async () => {
        newRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(view.result.current.project?.status).toBe("OUTLINE");
      });
      oldRead.resolve(success(inspirationProject));
      await Promise.resolve();
      expect(client.getQueryData(key)).toMatchObject({ status: "OUTLINE" });
      view.unmount();
    } finally {
      oldRead.resolve(success(inspirationProject));
      newRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
    }
  });

  it("新读已确认项目后，旧项目对账被取消不能重新隐藏它", async () => {
    const oldRead = controlled<Response>();
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        if (++reads === 1) return oldRead.promise;
        return Promise.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
      })
    );
    const key = qk.project(projectId);
    client.setQueryData(key, inspirationProject);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const abort = new AbortController();
    const reading = createDirectorTurnPorts(client, projectId).readProject?.({
      signal: abort.signal,
      traceId
    });
    const failed = expect(reading).rejects.toThrow();
    try {
      await waitFor(() => {
        expect(reads).toBe(1);
      });
      await act(async () => {
        await view.result.current.refetch();
      });
      await waitFor(() => {
        expect(view.result.current.project?.status).toBe("OUTLINE");
      });
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeNull();
      abort.abort();
      oldRead.resolve(success(inspirationProject));
      await failed;
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeNull();
      expect(client.getQueryData(key)).toMatchObject({ status: "OUTLINE" });
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    } finally {
      abort.abort();
      oldRead.resolve(success(inspirationProject));
      view.unmount();
    }
  });

  it("收到阶段拒绝后同步卸载，也先保留项目未确认标志", async () => {
    const projectRead = controlled<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST")
          return Promise.resolve(
            Response.json({ error_code: "project.invalid_transition", params: {}, ...meta }, { status: 409 })
          );
        return projectRead.promise;
      })
    );
    client.setQueryData(qk.project(projectId), inspirationProject);
    const controller = createController();
    let disposed: Promise<void> | undefined;
    controller.subscribe(() => {
      if (!disposed && controller.getSnapshot().error) disposed = controller.dispose();
    });
    try {
      await controller.send("海边");
      await disposed;
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      expect(client.getQueryState(qk.project(projectId))?.isInvalidated).toBe(true);
    } finally {
      projectRead.resolve(success(inspirationProject));
    }
  });
  it("真实 CSRF 刷新仍被拒绝时不结算原 POST，稍后由原消息对恢复", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const writes: RequestInit[] = [];
    const reads: number[] = [];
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
        reads.push(Date.now());
        return Promise.resolve(pageResponse(committed ? complete : empty));
      })
    );
    const controller = createController();
    try {
      const sending = controller.send("海边");
      await vi.advanceTimersByTimeAsync(0);
      await sending;
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).toHaveLength(3);
      expect(reads).toEqual([0]);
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
      await vi.advanceTimersByTimeAsync(4_999);
      expect(reads).toEqual([0]);
      expect(controller.getSnapshot().turn?.status).toBe("processing");
      await vi.advanceTimersByTimeAsync(1);
      expect(reads).toEqual([0, 5_000]);
      expect(controller.getSnapshot().turn?.status).toBe("succeeded");
      expect(writes).toHaveLength(3);
    } finally {
      await controller.dispose();
      vi.useRealTimers();
    }
  });

  it("多页历史持续处理中时，每个窗口最多读取五轮并只按原身份重放", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const message = (messageId: number, taskId: number, sequence: number) => ({
      ...user,
      id: id(messageId),
      client_message_id: id(messageId),
      task_id: id(taskId),
      sequence
    });
    const pages: DirectorHistoryPage[] = [
      { items: [message(3, 13, 3)], cursor: null, next_cursor: "a" },
      { items: [message(4, 14, 2)], cursor: "a", next_cursor: "b" },
      { items: [message(5, 15, 1)], cursor: "b", next_cursor: null }
    ];
    client.setQueryData(qk.directorMessages(projectId), { pages, pageParams: [null, "a", "b"] });
    const reads: { time: number; cursor: string | null }[] = [];
    const writes: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          writes.push(init);
          return Promise.resolve(
            Response.json(
              { error_code: "request.idempotency_in_progress", params: {}, ...meta },
              { status: 409 }
            )
          );
        }
        const cursor = new URL(path, "http://localhost").searchParams.get("cursor");
        const page = pages.find((candidate) => candidate.cursor === cursor);
        if (!page) throw new Error("未知分页游标");
        reads.push({ time: Date.now(), cursor });
        return Promise.resolve(pageResponse(page));
      })
    );
    const controller = createController();
    try {
      const sending = controller.send("海边");
      await vi.advanceTimersByTimeAsync(0);
      await sending;
      await vi.advanceTimersByTimeAsync(30_000);
      const readTimes = [0, 5_000, 11_000, 19_000, 29_000];
      expect(reads).toEqual(
        readTimes.flatMap((time) => [null, "a", "b"].map((cursor) => ({ time, cursor })))
      );
      expect(writes).toHaveLength(6);
      expect(writes.every((write) => write.body === writes[0]?.body)).toBe(true);
      expect(
        writes.every(
          (write) =>
            new Headers(write.headers).get("Idempotency-Key") ===
            new Headers(writes[0]?.headers).get("Idempotency-Key")
        )
      ).toBe(true);
      expect(controller.getSnapshot()).toMatchObject({
        turn: { status: "outcome_unknown" },
        reconciling: false
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(reads).toHaveLength(15);
      expect(writes).toHaveLength(6);
    } finally {
      await controller.dispose();
      client.clear();
      vi.useRealTimers();
    }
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

  it.each([
    { code: "llm.gateway_circuit_tripped", params: { input_budget_tokens: 10, required_tokens: 11 } },
    { code: "llm.gateway_circuit_tripped", params: { gateway_error_code: "llm.provider_protocol_error" } },
    { code: "system.unknown", params: {} }
  ])("旧 Gateway 失败经同 key 终态重放后不再阻挡阶段推进：%j", async ({ code, params }) => {
    const posts: { body: string; key: string | null }[] = [];
    const nextUser = {
      ...user,
      id: id(3),
      client_message_id: id(3),
      content: "新一轮",
      sequence: 2,
      task_id: id(20)
    };
    const nextReply = { ...reply, id: id(4), sequence: 3, reply_to_message_id: nextUser.id, task_id: id(20) };
    let afterNewTurn = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") {
          if (typeof init.body !== "string") throw new Error("缺少请求正文");
          posts.push({ body: init.body, key: new Headers(init.headers).get("Idempotency-Key") });
          if (posts.length === 2) {
            afterNewTurn = true;
            return Promise.resolve(
              success({ mode: "sync", user_message: nextUser, assistant_message: nextReply, task_id: id(20) })
            );
          }
          return Promise.resolve(
            Response.json(
              { error_code: posts.length === 3 ? code : "llm.gateway_circuit_tripped", params, ...meta },
              {
                status: 503,
                headers: posts.length === 3 ? { "X-Director-Idempotency-Status": "failed_final" } : {}
              }
            )
          );
        }
        return Promise.resolve(
          pageResponse({ ...empty, items: afterNewTurn ? [nextReply, nextUser, user] : [user] })
        );
      })
    );
    let next = 0;
    const controller = createDirectorTurnController({
      ports: createDirectorTurnPorts(client, projectId),
      createMessageId: () => (++next === 1 ? user.id : nextUser.id),
      createKey: () => parseIdempotencyKey(`director.message.create:${id(100 + next)}`),
      createTraceId: () => traceId
    });
    controllers.push(controller);
    await controller.send("海边");
    expect(controller.getSnapshot().turn?.status).toBe("retryable");
    const oldKey = controller.getSnapshot().turn?.intent.key;
    if (!oldKey) throw new Error("缺少旧身份");
    await controller.startNewTurn("新一轮");
    const history = new DirectorHistory({
      pages: [{ ...empty, items: [nextReply, nextUser, user] }],
      pageParams: [null]
    });
    expect(selectDirectorStageReadiness(history, controller.getSnapshot()).mainTurnPending).toBe(true);
    await controller.continueReconciliation(oldKey);
    expect(posts[2]).toEqual(posts[0]);
    expect(controller.getSnapshot().turn).toMatchObject({
      status: "failed_final",
      settlement: { type: "failed_final", reason: code },
      view: { kind: "pending_reply", user }
    });
    expect(selectDirectorStageReadiness(history, controller.getSnapshot())).toEqual({
      hasSuccessfulPair: true,
      mainTurnPending: false
    });
  });

  it.each(["failed_retryable", "FAILED_FINAL", "failed_final, failed_final"])(
    "未知终态响应头值 %s 不能结束原身份",
    async (header) => {
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string, init: RequestInit) => {
          if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
          if (init.method !== "POST") return Promise.resolve(pageResponse(empty));
          return Promise.resolve(
            Response.json(
              { error_code: "llm.gateway_circuit_tripped", params: {}, ...meta },
              { status: 503, headers: { "X-Director-Idempotency-Status": header } }
            )
          );
        })
      );
      const controller = createController();
      await controller.send("海边");
      await controller.retry();
      expect(controller.getSnapshot().turn).toMatchObject({ status: "retryable", settlement: null });
    }
  );

  it("CSRF token 请求上的终态头不能冒充 Director POST 的结局", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        if (path !== "/api/auth/csrf") throw new Error("不应发送 Director POST");
        return Promise.resolve(
          Response.json(
            { error_code: "llm.gateway_circuit_tripped", params: {}, ...meta },
            { status: 503, headers: { "X-Director-Idempotency-Status": "failed_final" } }
          )
        );
      })
    );
    const outcome = await sendDirectorMessage(
      projectId,
      { client_message_id: user.id, content: user.content, response_mode: "sync" },
      { idempotencyKey: parseIdempotencyKey(`director.message.create:${id(100)}`), traceId }
    ).catch((error: unknown) => error);
    expect(outcome).toMatchObject({ errorCode: "llm.gateway_circuit_tripped" });
    expect(outcome).toMatchObject({ directorFinalReplay: undefined });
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

  it("回合持有的历史证据与分页矛盾时也必须报告完整性错误", async () => {
    const turn = reduceDirectorTurn(
      startDirectorTurn({
        type: "optimistic_started",
        key: parseIdempotencyKey(`director.message.create:${id(100)}`),
        body: { client_message_id: user.id, content: user.content, response_mode: "sync" }
      }),
      { type: "authoritative_pages_merged", messages: [user, reply], hasNextPage: false }
    ).state;
    const snapshot = { ...EMPTY_DIRECTOR_TURN_SNAPSHOT, turn, traceId };
    client.setQueryData(qk.directorMessages(projectId), {
      pages: [{ ...complete, items: [reply, { ...user, content: "不同正文" }] }],
      pageParams: [null]
    });
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useDirectorHistory(projectId, snapshot), { wrapper });
    await waitFor(() => {
      expect(view.result.current.history).toBeUndefined();
      expect(view.result.current.error).toMatchObject({ reason: "conflicting_message" });
    });
    expect(snapshot.turn.view.kind).toBe("paired");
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
      .mockImplementation(() => Promise.resolve(success({ ...project, status: "OUTLINE" })));
    vi.stubGlobal("fetch", fetch);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const signal = new AbortController();
    const reading = createDirectorTurnPorts(client, projectId).readProject?.({
      signal: signal.signal,
      traceId
    });
    const failed = expect(reading).rejects.toBeInstanceOf(DirectorTurnControllerError);
    try {
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      act(() => {
        signal.abort(new DirectorTurnControllerError("项目刷新超时"));
      });
      expect(view.result.current.isError).toBe(true);
      expect(view.result.current.project).toBeNull();
      // 自动接手已完成后，用户仍可以发起一次独立的手动刷新。
      await waitFor(() => {
        expect(view.result.current.project?.status).toBe("OUTLINE");
      });
      await act(async () => {
        const result = await view.result.current.refetch();
        expect(result.isSuccess).toBe(true);
      });
      await waitFor(() => {
        expect(view.result.current.isSuccess).toBe(true);
        expect(view.result.current.project?.status).toBe("OUTLINE");
      });
      pending.resolve(success(project));
      await failed;
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeNull();
      expect(client.getQueryData(qk.project(projectId))).toMatchObject({ status: "OUTLINE" });
    } finally {
      signal.abort();
      pending.resolve(success(project));
      await failed;
      view.unmount();
    }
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
      .mockImplementation(() => Promise.resolve(success({ ...project, status: "OUTLINE" })));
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
      .mockImplementation(() => Promise.resolve(success({ ...project, status: "OUTLINE" })));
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

  it.each(["director.turn_superseded", "project.invalid_transition"] as const)(
    "%s 触发的权威项目读取不被工作台卸载 Director 子视图中止",
    async (code) => {
      const projectRead = controlled<Response>();
      let projectReads = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string, init: RequestInit) => {
          if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
          if (init.method === "POST")
            return Promise.resolve(Response.json({ error_code: code, params: {}, ...meta }, { status: 409 }));
          if (path.endsWith("?limit=50")) return Promise.resolve(pageResponse(empty));
          projectReads++;
          return projectRead.promise;
        })
      );
      client.setQueryData(qk.project(projectId), inspirationProject);
      const controller = createController();
      function DirectorChild(): ReactElement {
        useEffect(() => () => void controller.dispose(), []);
        return createElement("button", { onClick: () => void controller.send("海边") }, "发送");
      }
      function Harness(): ReactElement {
        const query = useProjectDetail(projectId);
        return createElement(WorkspaceProjectBoundary, {
          projectId,
          pathname: `/projects/${projectId}/inspiration`,
          sidebarCollapsed: false,
          onToggleSidebar: () => undefined,
          onBackToProjects: () => undefined,
          query,
          children: createElement(DirectorChild)
        });
      }
      const wrapper = ({ children }: PropsWithChildren): ReactElement =>
        createElement(QueryClientProvider, { client }, children);
      render(createElement(Harness), { wrapper });
      try {
        await userEvent.setup().click(screen.getByRole("button", { name: "发送" }));
        await waitFor(() => expect(screen.queryByRole("button", { name: "发送" })).not.toBeInTheDocument());
        await waitFor(() => {
          expect(projectReads).toBeGreaterThan(0);
        });
        projectRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
        await waitFor(() => {
          expect(client.getQueryData(qk.project(projectId))).toMatchObject({ status: "OUTLINE" });
        });
        await waitFor(() =>
          expect(
            screen.getByText("大纲规划", { selector: "strong[data-project-status='OUTLINE']" })
          ).toBeVisible()
        );
      } finally {
        projectRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
      }
    }
  );

  it("被交接的项目读取等待标志前的共享 GET，再由工作台发起新的权威读取", async () => {
    const oldRead = controlled<Response>();
    const directRead = controlled<Response>();
    const recoveryRead = controlled<Response>();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(directRead.promise)
      .mockReturnValueOnce(recoveryRead.promise);
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(qk.project(projectId), inspirationProject);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const prior = view.result.current.refetch();
    const abort = new AbortController();
    let direct: Promise<void> | undefined;
    try {
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      direct = createDirectorTurnPorts(client, projectId).readProject?.({ signal: abort.signal, traceId });
      void direct?.catch(() => undefined);
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(2);
      });
      act(() => {
        abort.abort();
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(view.result.current.project).toBeNull();
      await act(async () => {
        oldRead.resolve(success(inspirationProject));
        await prior;
      });
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(3);
      });
      expect(view.result.current.project).toBeNull();
      await act(async () => {
        recoveryRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(view.result.current.project?.status).toBe("OUTLINE");
      });
      directRead.resolve(success(inspirationProject));
      await expect(direct).rejects.toThrow();
      expect(client.getQueryData(qk.project(projectId))).toMatchObject({ status: "OUTLINE" });
    } finally {
      abort.abort();
      oldRead.resolve(success(inspirationProject));
      directRead.resolve(success(inspirationProject));
      recoveryRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
      view.unmount();
    }
  });

  it("交接后的项目读取返回 404 时保留真实错误，不循环重试或发布旧阶段", async () => {
    const directRead = controlled<Response>();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(directRead.promise)
      .mockResolvedValue(
        Response.json({ error_code: "project.not_found", params: {}, ...meta }, { status: 404 })
      );
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(qk.project(projectId), inspirationProject);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const abort = new AbortController();
    const direct = createDirectorTurnPorts(client, projectId).readProject?.({
      signal: abort.signal,
      traceId
    });
    void direct?.catch(() => undefined);
    try {
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      act(() => {
        abort.abort();
      });
      await waitFor(() => {
        expect(view.result.current.error).toMatchObject({ errorCode: "project.not_found" });
      });
      expect(view.result.current.project).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(2);
      directRead.resolve(success(inspirationProject));
      await expect(direct).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      abort.abort();
      directRead.resolve(success(inspirationProject));
      view.unmount();
    }
  });

  it("手动刷新接管在途的自动项目读取时，旧取消不能重新标记已启动的新读", async () => {
    const directRead = controlled<Response>();
    const automaticRead = controlled<Response>();
    const manualRead = controlled<Response>();
    const signals: AbortSignal[] = [];
    const fetch = vi.fn((_path: string, init: RequestInit) => {
      if (init.signal) signals.push(init.signal);
      if (signals.length === 1) return directRead.promise;
      if (signals.length === 2) return automaticRead.promise;
      return manualRead.promise;
    });
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(qk.project(projectId), inspirationProject);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const abort = new AbortController();
    const direct = createDirectorTurnPorts(client, projectId).readProject?.({
      signal: abort.signal,
      traceId
    });
    void direct?.catch(() => undefined);
    try {
      await waitFor(() => {
        expect(signals).toHaveLength(1);
      });
      act(() => {
        abort.abort();
      });
      await waitFor(() => {
        expect(signals).toHaveLength(2);
      });
      const manual = view.result.current.refetch();
      await waitFor(() => {
        expect(signals).toHaveLength(3);
      });
      expect(signals[1]?.aborted).toBe(true);
      await act(async () => {
        manualRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
        await manual;
      });
      await waitFor(() => {
        expect(view.result.current.project?.status).toBe("OUTLINE");
      });
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeNull();
      directRead.resolve(success(inspirationProject));
      automaticRead.resolve(success(inspirationProject));
      await expect(direct).rejects.toThrow();
      expect(client.getQueryData(qk.project(projectId))).toMatchObject({ status: "OUTLINE" });
    } finally {
      abort.abort();
      directRead.resolve(success(inspirationProject));
      automaticRead.resolve(success(inspirationProject));
      manualRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
      view.unmount();
    }
  });

  it("工作台离开时取消接手的项目读取，迟到结果不会恢复旧 session 中的阶段", async () => {
    const directRead = controlled<Response>();
    const recoveryRead = controlled<Response>();
    const signals: AbortSignal[] = [];
    const fetch = vi.fn((_path: string, init: RequestInit) => {
      if (init.signal) signals.push(init.signal);
      return signals.length === 1 ? directRead.promise : recoveryRead.promise;
    });
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(qk.project(projectId), inspirationProject);
    const wrapper = ({ children }: PropsWithChildren): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useProjectDetail(projectId), { wrapper });
    const abort = new AbortController();
    const direct = createDirectorTurnPorts(client, projectId).readProject?.({
      signal: abort.signal,
      traceId
    });
    void direct?.catch(() => undefined);
    try {
      await waitFor(() => {
        expect(signals).toHaveLength(1);
      });
      act(() => {
        abort.abort();
      });
      await waitFor(() => {
        expect(signals).toHaveLength(2);
      });
      view.unmount();
      expect(signals[1]?.aborted).toBe(true);
      directRead.resolve(success(inspirationProject));
      recoveryRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
      await expect(direct).rejects.toThrow();
      await Promise.resolve();
      expect(client.getQueryData(qk.project(projectId))).toMatchObject({ status: "INSPIRATION" });
      expect(client.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      abort.abort();
      directRead.resolve(success(inspirationProject));
      recoveryRead.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
      view.unmount();
    }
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
    expect(controller.getSnapshot().turn).toBeNull();
    expect(calls).toHaveLength(2);
    expect(retired.getQueryData(qk.directorMessages(projectId))).toBeUndefined();
    owner.getSnapshot().client.clear();
  });

  it("session 轮换会中止所选旧 key 的重放，迟到回包不能恢复任何旧身份", async () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const retired = owner.getSnapshot().client;
    const firstPost = controlled<Response>();
    const replayPost = controlled<Response>();
    const writes: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method !== "POST") return Promise.resolve(pageResponse(empty));
        writes.push(init);
        if (writes.length === 1) return firstPost.promise;
        if (writes.length === 2)
          return Promise.resolve(
            Response.json(
              { error_code: "director.message_id_conflict", params: {}, ...meta },
              { status: 409 }
            )
          );
        return replayPost.promise;
      })
    );
    const first = createDirectorTurnController({
      ports: createDirectorTurnPorts(retired, projectId),
      createMessageId: () => user.id,
      createKey: () => parseIdempotencyKey(`director.message.create:${id(100)}`),
      createTraceId: () => traceId
    });
    controllers.push(first);
    const sending = first.send("海边");
    try {
      await waitFor(() => {
        expect(writes).toHaveLength(1);
      });
      await first.dispose();
      await sending;
      const resumed = createDirectorTurnController({
        ports: createDirectorTurnPorts(retired, projectId),
        createMessageId: () => id(3),
        createKey: () => parseIdempotencyKey(`director.message.create:${id(101)}`),
        createTraceId: () => traceId
      });
      controllers.push(resumed);
      await resumed.startNewTurn("新消息");
      const oldKey = resumed.getSnapshot().retainedTurns[0]?.turn.intent.key;
      if (!oldKey) throw new Error("旧 turn 身份缺失");
      await resumed.continueReconciliation(oldKey);
      await waitFor(() => {
        expect(writes).toHaveLength(3);
      });
      const next = owner.rotateSession().client;
      expect(writes[2]?.signal?.aborted).toBe(true);
      expect(resumed.getSnapshot().turn).toBeNull();
      replayPost.resolve(success(syncResponse));
      firstPost.resolve(success(syncResponse));
      await Promise.resolve();
      await Promise.resolve();
      expect(retired.getQueryData(qk.directorPendingTurn(projectId))).toBeUndefined();
      expect(retired.getQueryData(qk.directorMessages(projectId))).toBeUndefined();
      expect(next.getQueryData(qk.directorPendingTurn(projectId))).toBeUndefined();
      expect(writes).toHaveLength(3);
      next.clear();
    } finally {
      firstPost.resolve(success(syncResponse));
      replayPost.resolve(success(syncResponse));
    }
  });

  it("session 轮换中止项目对账后，迟到响应不能重建旧 session 的未确认标志", async () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const retired = owner.getSnapshot().client;
    retired.setQueryData(qk.project(projectId), inspirationProject);
    const pending = controlled<Response>();
    let projectReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST")
          return Promise.resolve(
            Response.json({ error_code: "director.turn_superseded", params: {}, ...meta }, { status: 409 })
          );
        if (path.endsWith("?limit=50")) return Promise.resolve(pageResponse(empty));
        projectReads++;
        return pending.promise;
      })
    );
    const controller = createDirectorTurnController({ ports: createDirectorTurnPorts(retired, projectId) });
    controllers.push(controller);
    const sending = controller.send("海边");
    try {
      await waitFor(() => {
        expect(projectReads).toBe(1);
      });
      expect(retired.getQueryData(qk.projectReconciliation(projectId))).toBeTruthy();
      const next = owner.rotateSession().client;
      await sending;
      pending.resolve(success({ ...inspirationProject, status: "OUTLINE" }));
      await Promise.resolve();
      expect(retired.getQueryData(qk.projectReconciliation(projectId))).toBeUndefined();
      expect(retired.getQueryData(qk.project(projectId))).toBeUndefined();
      expect(next.getQueryData(qk.projectReconciliation(projectId))).toBeUndefined();
      expect(next.getQueryData(qk.project(projectId))).toBeUndefined();
      next.clear();
    } finally {
      pending.resolve(success(inspirationProject));
    }
  });

  it("session 轮换清除已交接的未知身份，新 session 不恢复旧 turn", async () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const retired = owner.getSnapshot().client;
    const pending = controlled<Response>();
    let writes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit) => {
        if (path === "/api/auth/csrf") return Promise.resolve(success({ csrf_token: "csrf-token" }));
        if (init.method === "POST") writes++;
        return pending.promise;
      })
    );
    const first = createDirectorTurnController({ ports: createDirectorTurnPorts(retired, projectId) });
    controllers.push(first);
    const sending = first.send("海边");
    try {
      await waitFor(() => {
        expect(writes).toBe(1);
      });
      await first.dispose();
      await sending;
      expect(retired.getQueryData(qk.directorPendingTurn(projectId))).toBeTruthy();
      const next = owner.rotateSession().client;
      expect(retired.getQueryData(qk.directorPendingTurn(projectId))).toBeUndefined();
      expect(first.getSnapshot().turn).toBeNull();
      const fresh = createDirectorTurnController({ ports: createDirectorTurnPorts(next, projectId) });
      controllers.push(fresh);
      expect(fresh.getSnapshot().turn).toBeNull();
      pending.resolve(success(syncResponse));
      await Promise.resolve();
      expect(retired.getQueryData(qk.directorPendingTurn(projectId))).toBeUndefined();
      expect(next.getQueryData(qk.directorPendingTurn(projectId))).toBeUndefined();
      expect(writes).toBe(1);
      await fresh.dispose();
      next.clear();
    } finally {
      pending.resolve(success(syncResponse));
    }
  });
});
