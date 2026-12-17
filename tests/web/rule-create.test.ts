// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Rule 创建的默认卷、冻结身份、冲突对账与缓存边界。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuleResource } from "@narrative-maestro/shared";
import { InfiniteQueryObserver } from "@tanstack/react-query";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { ApiError } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { invalidateRuleLists } from "../../apps/web/src/api/query-cache.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createRuleListInfiniteQueryOptions } from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { submitRuleCreate, RuleCreateResponseError } from "../../apps/web/src/features/rules/create-api.ts";
import { fetchRuleListPage, type RuleListPage } from "../../apps/web/src/features/rules/api.ts";
import {
  createRuleCreateController,
  emptyRuleCreateForm,
  ruleCreateBodyFromForm,
  type RuleCreateController,
  type RuleCreateDependencies
} from "../../apps/web/src/features/rules/create-controller.ts";
import { RuleCreateFormView } from "../../apps/web/src/features/rules/create-form.tsx";

const PROJECT = "018f0000-0000-7000-8000-000000000a01";
const OTHER = "018f0000-0000-7000-8000-000000000a02";
const VOLUME = "018f0000-0000-7000-8000-000000000a03";
const VOLUME2 = "018f0000-0000-7000-8000-000000000a04";
const RULE = "018f0000-0000-7000-8000-000000000a05";
const TRACE = "018f0000-0000-7000-8000-000000000a06";
const REQUEST = "018f0000-0000-7000-8000-000000000a07";
const KEY = parseIdempotencyKey("rule.create:018f0000-0000-7000-8000-000000000a08");
const clients = new Set<ReturnType<typeof createAppQueryClient>>();
const controllers = new Set<RuleCreateController>();

function resource(volume = VOLUME, project = PROJECT, chapter = 2): RuleResource {
  return {
    id: RULE,
    project_id: project,
    volume_id: volume,
    chapter_number: chapter,
    detailed_outline: "",
    writing_constraints: { pov: "first" },
    hook_design: {},
    revision: 1
  };
}
function appClient() {
  const client = createAppQueryClient("browser");
  clients.add(client);
  return client;
}
function controller(client: ReturnType<typeof createAppQueryClient>, deps: RuleCreateDependencies = {}) {
  const owner = createRuleCreateController(PROJECT, client, {
    createKey: () => KEY,
    createTraceId: () => TRACE,
    ...deps
  });
  controllers.add(owner);
  return owner;
}
function form() {
  return { ...emptyRuleCreateForm(), chapter_number: "2", writing_constraints: '{"pov":"first"}' };
}
function envelope(data: unknown, status = 200, page?: unknown): Response {
  return new Response(
    JSON.stringify({
      data,
      ...(page === undefined ? {} : { page }),
      meta: { request_id: REQUEST, trace_id: TRACE }
    }),
    { status, headers: { "content-type": "application/json" } }
  );
}
function conflict(volume?: string): ApiError {
  return new ApiError({
    errorCode: "rule.chapter_conflict",
    params: volume ? { volume_id: volume } : {},
    httpStatus: 409,
    requestId: REQUEST,
    traceId: TRACE
  });
}

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, _options: LockOptions, operation: () => Promise<unknown>): Promise<unknown> =>
        operation()
    }
  });
});
afterEach(async () => {
  controllers.forEach((item) => {
    item.dispose();
  });
  controllers.clear();
  clients.forEach((item) => {
    item.clear();
  });
  clients.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("Rule create", () => {
  it("首次 CSRF 读取失败不能把未发出的规则写入交接为未知结果", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("offline", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const owner = controller(appClient());
    owner.setForm(form());
    await owner.submit();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(owner.getSnapshot()).toMatchObject({ kind: "editing", form: form() });
    expect(owner.getHandoff()?.kind).not.toBe("settlement_pending");
  });

  it("写请求无响应时保留身份，只有显式继续才同身份重放", async () => {
    vi.useFakeTimers();
    let resolveWrite!: (rule: RuleResource) => void;
    try {
      const write = new Promise<RuleResource>((resolve) => {
        resolveWrite = resolve;
      });
      const execute = vi
        .fn<NonNullable<RuleCreateDependencies["execute"]>>()
        .mockReturnValueOnce(write)
        .mockResolvedValueOnce(resource());
      const owner = controller(appClient(), { execute, refresh: () => Promise.resolve() });
      owner.setForm(form());
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(owner.getSnapshot()).toMatchObject({ kind: "settlement_pending" });
      expect(execute.mock.calls[0]?.[2].signal?.aborted).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
      await expect(pending).resolves.toBeUndefined();
      resolveWrite(resource());
      await Promise.resolve();
      expect(owner.getSnapshot().kind).toBe("settlement_pending");
      await expect(owner.continueCreate()).resolves.toMatchObject({ id: RULE });
      expect(execute.mock.calls[1]?.[1]).toEqual(execute.mock.calls[0]?.[1]);
      expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY);
      expect(execute.mock.calls[1]?.[2].traceId).toBe(TRACE);
    } finally {
      vi.useRealTimers();
    }
  });

  it("离线时销毁控制器会取消已暂停的创建冲突查询", async () => {
    const client = appClient();
    const key = qk.rules(PROJECT, { chapter_number: 2, volume_id: null });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const owner = controller(client, { execute: () => Promise.reject(conflict()) });
    owner.setForm(form());
    onlineManager.setOnline(false);
    try {
      const pending = owner.submit();
      await vi.waitFor(() => {
        expect(client.getQueryState(key)?.fetchStatus).toBe("paused");
      });
      owner.dispose();
      await pending;
      expect(client.getQueryState(key)?.fetchStatus).toBe("idle");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      owner.dispose();
      onlineManager.setOnline(true);
    }
  });

  it("默认卷和显式卷发送不同命令语义，采用服务端真实卷与 ID", async () => {
    const calls: { input: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        calls.push({ input, ...(init === undefined ? {} : { init }) });
        if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
        return Promise.resolve(envelope(resource(VOLUME), 201));
      })
    );
    const identity = { idempotencyKey: KEY, traceId: TRACE };
    const defaultBody = ruleCreateBodyFromForm(form());
    expect((await submitRuleCreate(PROJECT, defaultBody, identity, () => undefined)).volume_id).toBe(VOLUME);
    const explicitBody = ruleCreateBodyFromForm({ ...form(), volume_id: VOLUME });
    expect((await submitRuleCreate(PROJECT, explicitBody, identity, () => undefined)).id).toBe(RULE);
    const writes = calls.filter((call) => call.input.endsWith("/rules"));
    expect(writes).toHaveLength(2);
    const firstBody = writes[0]?.init?.body;
    const secondBody = writes[1]?.init?.body;
    if (typeof firstBody !== "string" || typeof secondBody !== "string")
      throw new Error("写请求缺少 JSON body");
    expect(JSON.parse(firstBody) as unknown).toMatchObject({ chapter_number: 2, volume_id: null });
    expect(JSON.parse(secondBody) as unknown).toMatchObject({ chapter_number: 2, volume_id: VOLUME });
    expect(new Headers(writes[0]?.init?.headers).get("Idempotency-Key")).toBe(KEY);
    expect(new Headers(writes[0]?.init?.headers).get("X-Trace-Id")).toBe(TRACE);
    expect(new Headers(writes[0]?.init?.headers).get("X-CSRF-Token")).toBe("csrf-test");
  });

  it("无响应后只允许原 key、trace 和完整 body 对账，且成功前不写缓存", async () => {
    const client = appClient();
    const keyA = qk.rules(PROJECT, {});
    const keyB = qk.rules(PROJECT, { chapter_number: 2 });
    const other = qk.rules(OTHER, {});
    client.setQueryData(keyA, { pages: [], pageParams: [] });
    client.setQueryData(keyB, { pages: [], pageParams: [] });
    client.setQueryData(other, { pages: [], pageParams: [] });
    const execute = vi
      .fn<NonNullable<RuleCreateDependencies["execute"]>>()
      .mockRejectedValueOnce(new TypeError("连接断开"))
      .mockRejectedValueOnce(
        new ApiError({
          errorCode: "auth.csrf_invalid",
          params: {},
          httpStatus: 403,
          requestId: REQUEST,
          traceId: TRACE
        })
      )
      .mockResolvedValueOnce(resource());
    const owner = controller(client, { execute });
    owner.setForm(form());
    await owner.submit();
    const pending = owner.getSnapshot();
    expect(pending.kind).toBe("settlement_pending");
    if (pending.kind !== "settlement_pending") throw new Error("期望结果未知");
    expect(Object.isFrozen(pending.operation.body.writing_constraints)).toBe(true);
    expect(client.getQueryState(keyA)?.isInvalidated).toBe(false);
    expect(() => {
      owner.setForm({ ...form(), chapter_number: "3" });
    }).toThrow();
    await owner.continueCreate();
    expect(owner.getSnapshot()).toMatchObject({ kind: "settlement_pending", operation: pending.operation });
    await owner.continueCreate();
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[0]?.[1]).toBe(execute.mock.calls[2]?.[1]);
    expect(execute.mock.calls[0]?.[2].idempotencyKey).toBe(KEY);
    expect(execute.mock.calls[2]?.[2].idempotencyKey).toBe(KEY);
    expect(execute.mock.calls[2]?.[2].traceId).toBe(TRACE);
    expect(owner.getSnapshot()).toMatchObject({
      kind: "succeeded",
      rule: { id: RULE, volume_id: VOLUME },
      writerUnavailable: true
    });
    expect(client.getQueryState(keyA)?.isInvalidated).toBe(true);
    expect(client.getQueryState(keyB)?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  });

  it("真实 typed POST 断线后继续确认仍发送同一 key、trace 和 JSON body", async () => {
    const writes: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
        if (init === undefined) throw new Error("缺少写请求配置");
        writes.push(init);
        return writes.length === 1
          ? Promise.reject(new TypeError("连接断开"))
          : Promise.resolve(envelope(resource(), 201));
      })
    );
    const owner = controller(appClient());
    owner.setForm(form());
    await owner.submit();
    expect(owner.getSnapshot().kind).toBe("settlement_pending");
    await expect(owner.continueCreate()).resolves.toEqual(resource());
    expect(writes).toHaveLength(2);
    expect(writes[0]?.body).toBe(writes[1]?.body);
    for (const write of writes) {
      expect(new Headers(write.headers).get("Idempotency-Key")).toBe(KEY);
      expect(new Headers(write.headers).get("X-Trace-Id")).toBe(TRACE);
    }
    expect(owner.getSnapshot().kind).toBe("succeeded");
  });

  it("同一创建尚未结算时重复提交只产生一个操作", async () => {
    let finish: ((value: RuleResource) => void) | undefined;
    const response = new Promise<RuleResource>((resolve) => {
      finish = resolve;
    });
    const execute = vi.fn<NonNullable<RuleCreateDependencies["execute"]>>().mockReturnValue(response);
    const createKey = vi.fn(() => KEY);
    const createTraceId = vi.fn(() => TRACE);
    const client = appClient();
    const owner = controller(client, { execute, createKey, createTraceId });
    owner.setForm(form());
    const first = owner.submit();
    const duplicate = owner.submit();
    expect(duplicate).toBe(first);
    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    expect(createKey).toHaveBeenCalledTimes(1);
    expect(createTraceId).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(qk.rules(PROJECT))).toBeUndefined();
    finish?.(resource());
    await expect(first).resolves.toEqual(resource());
    await expect(duplicate).resolves.toEqual(resource());
    expect(owner.getSnapshot().kind).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("创建成功后列表刷新失败保留成功结果，不重发创建", async () => {
    const refreshError = new Error("列表不可用");
    const execute = vi.fn<NonNullable<RuleCreateDependencies["execute"]>>().mockResolvedValue(resource());
    const refresh = vi.fn<NonNullable<RuleCreateDependencies["refresh"]>>().mockRejectedValue(refreshError);
    const owner = controller(appClient(), { execute, refresh });
    owner.setForm(form());
    await expect(owner.submit()).resolves.toEqual(resource());
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", rule: { id: RULE }, refreshError });
    await expect(owner.continueCreate()).resolves.toBeUndefined();
    await expect(owner.submit()).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("非空细纲创建成功后允许用于 Writer", async () => {
    const detail = "主角进入旧宅调查钟声";
    const owner = controller(appClient(), {
      execute: () => Promise.resolve({ ...resource(), detailed_outline: detail })
    });
    owner.setForm({ ...form(), detailed_outline: detail });
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({
      kind: "succeeded",
      rule: { detailed_outline: detail },
      writerUnavailable: false
    });
  });

  it("合法作者意图使用 shared 规范化后完整进入创建与响应", async () => {
    const intent = { id: "018f0000-0000-7000-8000-000000000a09", kind: "suspense", summary: "保留钟声" };
    const execute = vi
      .fn<NonNullable<RuleCreateDependencies["execute"]>>()
      .mockResolvedValue({ ...resource(), hook_design: { author_intents: [intent] } });
    const owner = controller(appClient(), { execute });
    owner.setForm({
      ...form(),
      hook_design: JSON.stringify({ author_intents: [{ ...intent, summary: "  保留钟声  " }] })
    });
    await owner.submit();
    expect(execute.mock.calls[0]?.[1].hook_design).toEqual({ author_intents: [intent] });
    expect(owner.getSnapshot()).toMatchObject({
      kind: "succeeded",
      rule: { hook_design: { author_intents: [intent] } }
    });
  });

  it("写前无缓存的在途列表完成后必须再读取，不能把旧页当作写后结果", async () => {
    const client = appClient();
    let finishOld: ((page: RuleListPage) => void) | undefined;
    const old = new Promise<RuleListPage>((resolve) => {
      finishOld = resolve;
    });
    const scope = { projectId: PROJECT, chapterNumber: null, volumeId: null };
    const fetcher = vi
      .fn()
      .mockReturnValueOnce(old)
      .mockResolvedValueOnce({
        scope,
        items: [resource()],
        cursor: null,
        next_cursor: null
      });
    const observer = new InfiniteQueryObserver(
      client,
      createRuleListInfiniteQueryOptions(PROJECT, {}, fetcher)
    );
    const unsubscribe = observer.subscribe(() => undefined);
    await waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
    const owner = controller(client, { execute: () => Promise.resolve(resource()) });
    owner.setForm(form());
    const cacheProbe = vi.spyOn(client.getQueryCache(), "findAll");
    const writing = owner.submit();
    await waitFor(() => {
      expect(cacheProbe).toHaveBeenCalled();
    });
    finishOld?.({ scope, items: [], cursor: null, next_cursor: null });
    await writing;
    expect(fetcher).toHaveBeenCalledTimes(2);
    const data = client.getQueryData<{ pages: RuleListPage[] }>(qk.rules(PROJECT, {}));
    expect(data?.pages[0]?.items[0]?.id).toBe(RULE);
    unsubscribe();
  });

  it.each(["[]", "null", '"x"', "{", '{"author_intents":[{"kind":"unknown"}]}'])(
    "非法 JSON 或作者意图 %s 在请求前拒绝",
    async (invalid) => {
      const execute = vi.fn<NonNullable<RuleCreateDependencies["execute"]>>();
      const owner = controller(appClient(), { execute });
      owner.setForm({ ...form(), hook_design: invalid });
      await owner.submit();
      expect(execute).not.toHaveBeenCalled();
      expect(owner.getSnapshot().kind).toBe("editing");
      const state = owner.getSnapshot();
      expect(state.kind === "editing" && state.error instanceof Error).toBe(true);
    }
  );

  it.each([
    { field: "writing_constraints", input: '{"外部编号":9007199254740993}' },
    { field: "hook_design", input: '{"数组":[-9007199254740993]}' },
    { field: "writing_constraints", input: "[]" },
    { field: "writing_constraints", input: JSON.stringify({ value: "x".repeat(32 * 1024) }) },
    { field: "hook_design", input: JSON.stringify({ value: "x".repeat(16 * 1024) }) }
  ] as const)("非法或超限的 $field 在请求前拒绝", async ({ field, input }) => {
    const execute = vi.fn<NonNullable<RuleCreateDependencies["execute"]>>();
    const owner = controller(appClient(), { execute });
    owner.setForm({ ...form(), [field]: input });
    await owner.submit();
    expect(execute).not.toHaveBeenCalled();
    const state = owner.getSnapshot();
    expect(state.kind).toBe("editing");
    if (state.kind !== "editing") throw new Error("非法输入后应停留在编辑态");
    expect(state.error).toBeInstanceOf(Error);
  });

  it("显式选卷遇同号冲突只查该卷，拒绝其他卷的安排", async () => {
    const client = appClient();
    const execute = vi.fn<NonNullable<RuleCreateDependencies["execute"]>>().mockRejectedValue(conflict());
    const findConflict = vi
      .fn<NonNullable<RuleCreateDependencies["findConflict"]>>()
      .mockResolvedValue(resource(VOLUME2));
    const owner = controller(client, { execute, findConflict });
    owner.setForm({ ...form(), volume_id: VOLUME });
    await owner.submit();
    expect(findConflict).toHaveBeenCalledWith(client, PROJECT, 2, expect.any(AbortSignal), VOLUME);
    expect(owner.getSnapshot()).toMatchObject({
      kind: "editing",
      form: { volume_id: VOLUME },
      conflictRule: null,
      conflictRefreshError: expect.any(Error) as Error,
      error: { errorCode: "rule.chapter_conflict" }
    });
    expect(client.getQueryData(qk.rules(PROJECT, {}))).toBeUndefined();
    await owner.submit();
    expect(execute).toHaveBeenCalledTimes(1);
    owner.setForm({ ...form(), chapter_number: "3" });
    expect(owner.getSnapshot()).toMatchObject({ kind: "editing", conflictRule: null });
  });

  it("未指定卷发生冲突，用回执提供的默认卷重读", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        calls.push(input);
        return Promise.resolve(
          envelope([resource(VOLUME2)], 200, { cursor: null, next_cursor: null, limit: 20, has_more: false })
        );
      })
    );
    const client = appClient();
    const owner = controller(client, { execute: () => Promise.reject(conflict(VOLUME2)) });
    owner.setForm(form());
    await owner.submit();
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0] ?? "", "https://example.invalid");
    expect(url.searchParams.get("chapter_number")).toBe("2");
    expect(url.searchParams.get("volume_id")).toBe(VOLUME2);
    expect(owner.getSnapshot()).toMatchObject({
      kind: "editing",
      conflictRule: { id: RULE, volume_id: VOLUME2 }
    });
    expect(client.getQueryData(qk.rules(PROJECT, { chapter_number: 2, volume_id: VOLUME2 }))).toBeDefined();
    owner.setForm({ ...form(), volume_id: VOLUME });
    expect(owner.getSnapshot()).toMatchObject({ conflictRule: null });
  });

  it("缺少卷的旧回执不能用跨卷同号列表的第一行冒充冲突结果", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          envelope([resource(), { ...resource(VOLUME2), id: VOLUME2 }], 200, {
            cursor: null,
            next_cursor: null,
            limit: 20,
            has_more: false
          })
        )
      )
    );
    const owner = controller(appClient(), { execute: () => Promise.reject(conflict()) });
    owner.setForm(form());
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({
      kind: "editing",
      conflictRule: null,
      conflictRefreshError: expect.any(Error) as Error
    });
  });

  it("同项目写入取消冲突重读后不展示回滚行，保留草稿和精确重读入口", async () => {
    const client = appClient();
    const filters = { chapter_number: 2, volume_id: null };
    const page = { cursor: null, next_cursor: null, limit: 20, has_more: false };
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const read = vi
      .fn()
      .mockResolvedValueOnce(envelope([resource()], 200, page))
      .mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(envelope([resource(VOLUME2)], 200, page));
    vi.stubGlobal("fetch", read);
    await client.infiniteQuery(createRuleListInfiniteQueryOptions(PROJECT, filters, fetchRuleListPage));
    const execute = vi.fn<NonNullable<RuleCreateDependencies["execute"]>>().mockRejectedValue(conflict());
    const owner = controller(client, { execute });
    const draft = { ...form(), detailed_outline: "本地草稿" };
    owner.setForm(draft);
    await owner.submit();
    const view = render(createElement(RuleCreateFormView, { controller: owner }));
    const retry = () => screen.getByRole("button", { name: "重新读取此章规则" });
    try {
      fireEvent.click(retry());
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(3);
      });
      await act(async () => {
        await invalidateRuleLists(client, PROJECT);
      });
      expect(client.getQueryState(qk.rules(PROJECT, filters))?.isInvalidated).toBe(true);
      expect(owner.getSnapshot()).toMatchObject({
        kind: "editing",
        form: draft,
        conflictRule: null
      });
      fireEvent.click(retry());
      await screen.findByText(/章已有安排/u);
      expect(owner.getSnapshot()).toMatchObject({
        kind: "editing",
        form: draft,
        conflictRule: { volume_id: VOLUME2 },
        conflictRefreshError: null
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      finish(envelope([resource()], 200, page));
      view.unmount();
    }
  });

  it("重试冲突读取只接续原章节，读取期间离页可恢复且保留作者修改", async () => {
    const client = appClient();
    const execute = vi.fn<NonNullable<RuleCreateDependencies["execute"]>>().mockRejectedValue(conflict());
    let release!: (rule: RuleResource) => void;
    const findConflict = vi
      .fn<NonNullable<RuleCreateDependencies["findConflict"]>>()
      .mockRejectedValueOnce(new Error("网络故障"))
      .mockImplementationOnce(
        () =>
          new Promise<RuleResource>((done) => {
            release = done;
          })
      )
      .mockResolvedValueOnce(resource(VOLUME2));
    const owner = controller(client, { execute, findConflict });
    owner.setForm(form());
    await owner.submit();
    owner.setForm({ ...form(), chapter_number: "3" });
    await owner.retryConflictRead();
    expect(findConflict).toHaveBeenCalledTimes(1);
    owner.setForm(form());
    const edited = { ...form(), detailed_outline: "冲突后补写的细纲" };
    owner.setForm(edited);
    const read = owner.retryConflictRead();
    try {
      expect(owner.retryConflictRead()).toBe(read);
      const handoff = owner.getHandoff();
      expect(handoff).toMatchObject({
        kind: "editing",
        form: edited,
        baseline: { error: { errorCode: "rule.chapter_conflict" } }
      });
      owner.dispose();
      await read;
      expect(findConflict.mock.calls[1]?.[3].aborted).toBe(true);
      const restored = createRuleCreateController(PROJECT, client, { execute, findConflict }, handoff);
      controllers.add(restored);
      await restored.retryConflictRead();
      expect(restored.getSnapshot()).toMatchObject({
        kind: "editing",
        form: edited,
        conflictRule: { volume_id: VOLUME2 }
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(findConflict.mock.calls.map((args) => args[2])).toEqual([2, 2, 2]);
    } finally {
      release(resource());
    }
  });

  it("章节冲突时旧列表请求迟到不能覆盖重查结果", async () => {
    let finishOld: ((response: Response) => void) | undefined;
    const oldResponse = new Promise<Response>((resolve) => {
      finishOld = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(oldResponse)
      .mockResolvedValueOnce(
        envelope([resource(VOLUME2)], 200, { cursor: null, next_cursor: null, limit: 20, has_more: false })
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const filters = { chapter_number: 2, volume_id: VOLUME2 };
    const old = client
      .infiniteQuery(createRuleListInfiniteQueryOptions(PROJECT, filters, fetchRuleListPage))
      .catch(() => undefined);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const owner = controller(client, { execute: () => Promise.reject(conflict()) });
    owner.setForm({ ...form(), volume_id: VOLUME2 });
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({ kind: "editing", conflictRule: { volume_id: VOLUME2 } });
    finishOld?.(
      envelope([resource(VOLUME)], 200, { cursor: null, next_cursor: null, limit: 20, has_more: false })
    );
    await old;
    const cached = client.getQueryData<{ pages: { items: RuleResource[] }[] }>(qk.rules(PROJECT, filters));
    expect(cached?.pages[0]?.items[0]?.volume_id).toBe(VOLUME2);
  });

  it("响应身份不符属于结果未知，不得接受其他项目或卷", async () => {
    const owner = controller(appClient(), { execute: () => Promise.resolve(resource(VOLUME2)) });
    owner.setForm({ ...form(), volume_id: VOLUME });
    await owner.submit();
    const state = owner.getSnapshot();
    expect(state.kind === "settlement_pending" && state.error instanceof RuleCreateResponseError).toBe(true);
  });

  it("同章节却返回其他操作的 Rule 内容时不能误认创建成功", async () => {
    const owner = controller(appClient(), {
      execute: () =>
        Promise.resolve({
          ...resource(),
          detailed_outline: "别的操作创建的细纲",
          revision: 1
        })
    });
    owner.setForm(form());
    await owner.submit();
    const state = owner.getSnapshot();
    expect(state.kind === "settlement_pending" && state.error instanceof RuleCreateResponseError).toBe(true);
  });

  it("表单显示空细纲的 Writer 提示", async () => {
    const owner = controller(appClient(), {
      execute: () => Promise.resolve({ ...resource(), writing_constraints: {} })
    });
    render(createElement(RuleCreateFormView, { controller: owner }));
    fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "创建规则" }));
    await waitFor(() => {
      expect(screen.getByText("还没有填写本章细纲，补充后就能生成正文。")).toBeTruthy();
    });
  });

  it("会话退休中止旧提交，迟到成功不得更新新会话", async () => {
    const sessions = createSessionQueryClientOwner();
    const client = sessions.getSnapshot().client;
    let resolve: ((value: RuleResource) => void) | undefined;
    const pending = new Promise<RuleResource>((done) => {
      resolve = done;
    });
    const owner = controller(client, { execute: () => pending });
    owner.setForm(form());
    const running = owner.submit();
    await Promise.resolve();
    sessions.rotateSession();
    resolve?.(resource());
    await expect(running).resolves.toBeUndefined();
    expect(owner.getSnapshot().kind).not.toBe("succeeded");
    sessions.getSnapshot().client.clear();
  });
});
