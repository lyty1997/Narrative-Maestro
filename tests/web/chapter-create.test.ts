// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证章节创建身份、规则断言、错误恢复与表单交互。
 */

import type { ChapterResource, ErrorCode, RuleResource } from "@narrative-maestro/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { ApiClientContractError, ApiError } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import {
  ChapterCreateResponseError,
  submitChapterCreate
} from "../../apps/web/src/features/chapters/create-api.ts";
import {
  ChapterCreateAuthorityError,
  chapterCreateBodyFromForm,
  createChapterCreateController,
  emptyChapterCreateForm,
  type ChapterCreateController,
  type ChapterCreateDependencies
} from "../../apps/web/src/features/chapters/create-controller.ts";
import { ChapterCreateFormView } from "../../apps/web/src/features/chapters/create-form.tsx";
import { useChapterList } from "../../apps/web/src/features/chapters/use-chapter-list.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000a01";
const OTHER = "018f0000-0000-7000-8000-000000000a02";
const VOLUME = "018f0000-0000-7000-8000-000000000a03";
const VOLUME2 = "018f0000-0000-7000-8000-000000000a04";
const RULE = "018f0000-0000-7000-8000-000000000a05";
const CHAPTER = "018f0000-0000-7000-8000-000000000a06";
const TRACE = "018f0000-0000-7000-8000-000000000a07";
const REQUEST = "018f0000-0000-7000-8000-000000000a08";
const KEY = parseIdempotencyKey("chapter.create:018f0000-0000-7000-8000-000000000a09");
const KEY2 = parseIdempotencyKey("chapter.create:018f0000-0000-7000-8000-000000000a10");
const clients = new Set<ReturnType<typeof createAppQueryClient>>();
const controllers = new Set<ChapterCreateController>();

function chapter(volumeId = VOLUME, projectId = PROJECT, title = "章节标题"): ChapterResource {
  return {
    id: CHAPTER,
    project_id: projectId,
    volume_id: volumeId,
    chapter_number: 2,
    title,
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

function rule(volumeId = VOLUME, projectId = PROJECT, outline = "细纲"): RuleResource {
  return {
    id: RULE,
    project_id: projectId,
    volume_id: volumeId,
    chapter_number: 2,
    detailed_outline: outline,
    writing_constraints: {},
    hook_design: {},
    revision: 1
  };
}

function form() {
  return { ...emptyChapterCreateForm(), chapter_number: "2", title: "章节标题" };
}

function appClient(): ReturnType<typeof createAppQueryClient> {
  const client = createAppQueryClient("browser");
  clients.add(client);
  return client;
}

function owner(
  client: ReturnType<typeof createAppQueryClient>,
  deps: ChapterCreateDependencies = {}
): ChapterCreateController {
  const controller = createChapterCreateController(PROJECT, client, {
    createKey: () => KEY,
    createTraceId: () => TRACE,
    ...deps
  });
  controllers.add(controller);
  return controller;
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

function jsonBody(init?: RequestInit): unknown {
  if (typeof init?.body !== "string") throw new Error("写请求缺少 JSON body");
  return JSON.parse(init.body) as unknown;
}

function failure(code: ErrorCode, status: number): ApiError {
  return new ApiError({
    errorCode: code,
    params: {},
    httpStatus: status,
    requestId: REQUEST,
    traceId: TRACE
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, _options: LockOptions, operation: () => Promise<unknown>) => operation()
    }
  });
});
afterEach(async () => {
  controllers.forEach((controller) => {
    controller.dispose();
  });
  controllers.clear();
  clients.forEach((client) => {
    client.clear();
  });
  clients.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("Chapter create typed API", () => {
  it("默认卷、默认卷规则和显式卷规则发送明确 body 并采用服务端 ID", async () => {
    const calls: { input: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        calls.push({ input, ...(init === undefined ? {} : { init }) });
        if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
        const body = jsonBody(init) as { volume_id: string | null };
        return Promise.resolve(envelope(chapter(body.volume_id ?? VOLUME), 201));
      })
    );
    const identity = { idempotencyKey: KEY, traceId: TRACE };
    const plain = chapterCreateBodyFromForm(form(), PROJECT);
    const defaultRule = chapterCreateBodyFromForm({ ...form(), rule_id: RULE }, PROJECT, () => [rule()]);
    const otherRule = chapterCreateBodyFromForm({ ...form(), rule_id: RULE }, PROJECT, () => [rule(VOLUME2)]);
    for (const prepared of [plain, defaultRule, otherRule]) {
      const result = await submitChapterCreate(PROJECT, prepared.body, identity, () => undefined);
      expect(result.id).toBe(CHAPTER);
      expect("rule_id" in result).toBe(false);
    }
    const writes = calls.filter((call) => call.input.endsWith("/chapters"));
    expect(writes.map((call) => jsonBody(call.init))).toEqual([
      { chapter_number: 2, title: "章节标题", volume_id: null, rule_id: null },
      { chapter_number: 2, title: "章节标题", volume_id: VOLUME, rule_id: RULE },
      { chapter_number: 2, title: "章节标题", volume_id: VOLUME2, rule_id: RULE }
    ]);
    for (const call of writes) {
      const headers = new Headers(call.init?.headers);
      expect(headers.get("Idempotency-Key")).toBe(KEY);
      expect(headers.get("X-Trace-Id")).toBe(TRACE);
      expect(headers.get("X-CSRF-Token")).toBe("csrf-test");
    }
  });

  it.each([
    { ...chapter(), project_id: OTHER },
    { ...chapter(), chapter_number: 3 },
    { ...chapter(), title: "另一章" },
    { ...chapter(), volume_id: VOLUME2 },
    { ...chapter(), revision: 2 },
    { ...chapter(), status: "APPROVED" as const },
    { ...chapter(), git_ref: "abc1234", content_markdown: "已经发布的正文" },
    { ...chapter(), content_markdown: "不应出现在创建响应" }
  ])("不接受与冻结请求不符的成功响应", async (response) => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) =>
        Promise.resolve(
          input === "/api/auth/csrf" ? envelope({ csrf_token: "csrf-test" }) : envelope(response, 201)
        )
      )
    );
    const body = chapterCreateBodyFromForm({ ...form(), rule_id: RULE }, PROJECT, () => [rule()]).body;
    await expect(
      submitChapterCreate(PROJECT, body, { idempotencyKey: KEY, traceId: TRACE }, () => undefined)
    ).rejects.toBeInstanceOf(
      "content_markdown" in response && response.git_ref === null
        ? ApiClientContractError
        : ChapterCreateResponseError
    );
  });
});

describe("Chapter create controller", () => {
  it("无规则与空细纲允许创建，但结果标记 Writer 尚不可用", () => {
    expect(chapterCreateBodyFromForm(form(), PROJECT).writerUnavailable).toBe(true);
    expect(
      chapterCreateBodyFromForm({ ...form(), rule_id: RULE }, PROJECT, () => [rule(VOLUME, PROJECT, " ")])
        .writerUnavailable
    ).toBe(true);
    expect(
      chapterCreateBodyFromForm({ ...form(), rule_id: RULE }, PROJECT, () => [rule()]).writerUnavailable
    ).toBe(false);
  });

  it("重复点击合并为同一在途操作，确认前不写章节缓存", async () => {
    const client = appClient();
    const existing = { pages: [], pageParams: [] };
    client.setQueryData(qk.chapters(PROJECT), existing);
    const write = deferred<ChapterResource>();
    const execute = vi.fn<NonNullable<ChapterCreateDependencies["execute"]>>(() => write.promise);
    const controller = owner(client, { execute, refreshChapters: () => Promise.resolve() });
    controller.setForm(form());
    const first = controller.submit();
    const duplicate = controller.submit();
    expect(first).toBe(duplicate);
    await vi.waitFor(() => {
      expect(execute).toHaveBeenCalledOnce();
    });
    expect(client.getQueryData(qk.chapters(PROJECT))).toBe(existing);
    expect(client.getQueryState(qk.chapters(PROJECT))?.isInvalidated).toBe(false);
    write.resolve(chapter());
    await expect(first).resolves.toEqual(chapter());
    expect(controller.getSnapshot()).toMatchObject({ kind: "succeeded", chapter: { id: CHAPTER } });
  });

  it("写超时和迟到成功不确认结果，显式继续保留 key、trace、body", async () => {
    vi.useFakeTimers();
    const write = deferred<ChapterResource>();
    try {
      const execute = vi
        .fn<NonNullable<ChapterCreateDependencies["execute"]>>()
        .mockReturnValueOnce(write.promise)
        .mockResolvedValueOnce(chapter());
      const controller = owner(appClient(), { execute, refreshChapters: () => Promise.resolve() });
      controller.setForm(form());
      controller.selectRule(RULE);
      const pending = controller.submit(() => [rule()]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(controller.getSnapshot()).toMatchObject({ kind: "settlement_pending" });
      expect(execute.mock.calls[0]?.[2].signal?.aborted).toBe(true);
      await expect(pending).resolves.toBeUndefined();
      write.resolve(chapter());
      await Promise.resolve();
      expect(controller.getSnapshot().kind).toBe("settlement_pending");
      await expect(controller.continueCreate()).resolves.toEqual(chapter());
      expect(execute.mock.calls[1]?.[1]).toEqual(execute.mock.calls[0]?.[1]);
      expect(execute.mock.calls[1]?.[2]).toMatchObject({ idempotencyKey: KEY, traceId: TRACE });
    } finally {
      vi.useRealTimers();
    }
  });

  it("processing 与后续前置拒绝不能结算未知操作，成功前零缓存失效", async () => {
    const client = appClient();
    client.setQueryData(qk.chapters(PROJECT), { pages: [], pageParams: [] });
    client.setQueryData(qk.chapters(OTHER), { pages: [], pageParams: [] });
    const execute = vi
      .fn<NonNullable<ChapterCreateDependencies["execute"]>>()
      .mockRejectedValueOnce(failure("request.idempotency_in_progress", 409))
      .mockRejectedValueOnce(failure("auth.csrf_invalid", 403))
      .mockResolvedValueOnce(chapter());
    const controller = owner(client, { execute });
    controller.setForm(form());
    await controller.submit();
    expect(controller.getSnapshot().kind).toBe("settlement_pending");
    await controller.continueCreate();
    expect(controller.getSnapshot().kind).toBe("settlement_pending");
    expect(client.getQueryState(qk.chapters(PROJECT))?.isInvalidated).toBe(false);
    await controller.continueCreate();
    expect(controller.getSnapshot().kind).toBe("succeeded");
    expect(execute.mock.calls.map((call) => call[2].idempotencyKey)).toEqual([KEY, KEY, KEY]);
    expect(client.getQueryState(qk.chapters(PROJECT))?.isInvalidated).toBe(true);
    expect(client.getQueryState(qk.chapters(OTHER))?.isInvalidated).toBe(false);
  });

  it("章节号冲突保留表单并重读列表，规范化等价修改不换 key", async () => {
    const execute = vi
      .fn<NonNullable<ChapterCreateDependencies["execute"]>>()
      .mockRejectedValueOnce(failure("chapter.number_conflict", 409))
      .mockResolvedValueOnce(chapter(VOLUME, PROJECT, "新标题"));
    const refreshChapters = vi.fn(() => Promise.resolve());
    const keys = vi.fn().mockReturnValueOnce(KEY).mockReturnValueOnce(KEY2);
    const controller = owner(appClient(), { execute, refreshChapters, createKey: keys });
    controller.setForm(form());
    await controller.submit();
    expect(controller.getSnapshot()).toMatchObject({
      kind: "editing",
      form: form(),
      error: { errorCode: "chapter.number_conflict" }
    });
    expect(refreshChapters).toHaveBeenCalledOnce();
    controller.setForm({ ...form(), title: "  章节标题  " });
    await controller.submit();
    expect(execute).toHaveBeenCalledTimes(1);
    controller.setForm({ ...form(), title: "新标题" });
    await controller.submit();
    expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY2);
  });

  it.each(["rule.not_found", "volume.not_found"] as const)(
    "%s 只刷新规则并保留断言，不自动切默认卷",
    async (code) => {
      const execute = vi
        .fn<NonNullable<ChapterCreateDependencies["execute"]>>()
        .mockRejectedValueOnce(failure(code, 404))
        .mockResolvedValueOnce(chapter());
      const refreshRules = vi.fn(() => Promise.resolve());
      const keys = vi.fn().mockReturnValueOnce(KEY).mockReturnValueOnce(KEY2);
      const controller = owner(appClient(), { execute, refreshRules, createKey: keys });
      controller.setForm(form());
      controller.selectRule(RULE);
      await controller.submit(() => [rule()]);
      expect(controller.getSnapshot()).toMatchObject({
        kind: "editing",
        form: { rule_id: RULE },
        error: { errorCode: code }
      });
      expect(refreshRules).toHaveBeenCalledOnce();
      await controller.submit(() => [rule()]);
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[1]).toMatchObject({ rule_id: RULE, volume_id: VOLUME });
      controller.selectRule(null);
      await controller.submit();
      expect(execute.mock.calls[1]?.[1]).toMatchObject({ rule_id: null, volume_id: null });
      expect(execute.mock.calls[1]?.[2].idempotencyKey).toBe(KEY2);
    }
  );

  it.each([
    { label: "其他项目", rows: [rule(VOLUME, OTHER)] },
    { label: "其他章节", rows: [{ ...rule(), chapter_number: 3 }] },
    { label: "规则已消失", rows: [] },
    { label: "规则查询未确认", rows: undefined }
  ])("$label 的规则不得发起创建", async ({ rows }) => {
    const execute = vi.fn<NonNullable<ChapterCreateDependencies["execute"]>>();
    const controller = owner(appClient(), { execute });
    controller.setForm(form());
    controller.selectRule(RULE);
    await controller.submit(() => rows);
    const state = controller.getSnapshot();
    expect(state.kind).toBe("editing");
    if (state.kind !== "editing") throw new Error("期望编辑态");
    expect(state.error).toBeInstanceOf(ChapterCreateAuthorityError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("改章节号后保留原规则选择，未明确重选或清除前不能降级到默认卷", async () => {
    const execute = vi.fn<NonNullable<ChapterCreateDependencies["execute"]>>().mockResolvedValue(chapter());
    const controller = owner(appClient(), { execute });
    controller.setForm(form());
    controller.selectRule(RULE);
    controller.setForm({ ...form(), chapter_number: "3", rule_id: RULE });
    expect(controller.getSnapshot().form.rule_id).toBe(RULE);
    await controller.submit(() => []);
    const state = controller.getSnapshot();
    expect(state.kind).toBe("editing");
    if (state.kind !== "editing") throw new Error("期望编辑态");
    expect(state.error).toBeInstanceOf(ChapterCreateAuthorityError);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([false, true])("CSRF 加载失败后首次有效发送仍复核规则，透明重试=%s", async (retry) => {
    const fetchMock = vi.fn<(input: string, init: RequestInit) => Promise<Response>>();
    if (retry) {
      fetchMock
        .mockResolvedValueOnce(envelope({ csrf_token: "expired" }))
        .mockResolvedValueOnce(
          Response.json(
            { error_code: "auth.csrf_invalid", params: {}, request_id: REQUEST, trace_id: TRACE },
            { status: 403 }
          )
        );
    }
    fetchMock
      .mockResolvedValueOnce(new Response("offline", { status: 503 }))
      .mockResolvedValueOnce(envelope({ csrf_token: "fresh" }))
      .mockResolvedValueOnce(envelope(chapter(), 201));
    vi.stubGlobal("fetch", fetchMock);
    const controller = owner(appClient(), {
      createKey: vi.fn().mockReturnValueOnce(KEY).mockReturnValueOnce(KEY2)
    });
    controller.setForm(form());
    controller.selectRule(RULE);
    let rows: readonly RuleResource[] = [rule()];
    await controller.submit(() => rows);
    rows = [{ ...rule(VOLUME, PROJECT, ""), revision: 2 }];
    await controller.continueCreate();
    const posts = () => fetchMock.mock.calls.filter(([url]) => url.endsWith("/chapters"));
    expect(posts()).toHaveLength(retry ? 1 : 0);
    expect(controller.getSnapshot()).toMatchObject({ kind: "editing", form: { ...form(), rule_id: RULE } });
    await controller.submit(() => rows);
    expect(posts()).toHaveLength(retry ? 2 : 1);
    expect(controller.getSnapshot()).toMatchObject({
      kind: "succeeded",
      operation: { ruleRevision: 2, writerUnavailable: true, identity: { idempotencyKey: KEY2 } }
    });
  });

  it("等待首次 CSRF 超时仍可编辑，迟到令牌不能触发写入", async () => {
    const csrf = deferred<Response>();
    const fetchMock = vi.fn(() => csrf.promise);
    vi.stubGlobal("fetch", fetchMock);
    const controller = owner(appClient());
    controller.setForm(form());
    vi.useFakeTimers();
    try {
      const pending = controller.submit();
      await vi.advanceTimersByTimeAsync(30_000);
      await pending;
      expect(controller.getSnapshot()).toMatchObject({ kind: "editing", form: form() });
      expect(fetchMock).toHaveBeenCalledWith("/api/auth/csrf", expect.anything());
      await controller.continueCreate();
    } finally {
      csrf.resolve(envelope({ csrf_token: "late" }));
      vi.useRealTimers();
    }
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("等待首次 CSRF 的交接只保留编辑表单，不能用继续确认绕过规则复核", async () => {
    const csrf = deferred<Response>();
    const fetchMock = vi.fn(() => csrf.promise);
    vi.stubGlobal("fetch", fetchMock);
    const controller = owner(appClient());
    controller.setForm(form());
    controller.selectRule(RULE);
    const pending = controller.submit(() => [rule()]);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce();
    });
    const handoff = controller.getHandoff();
    controller.dispose();
    csrf.resolve(envelope({ csrf_token: "late" }));
    await pending;
    expect(handoff).toMatchObject({ kind: "editing", form: { ...form(), rule_id: RULE } });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("真实 POST 断线后继续确认时 CSRF 轮换失败，仍保留原写入和规则断言", async () => {
    const fetchMock = vi
      .fn<(input: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(envelope({ csrf_token: "expired" }))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(
        Response.json(
          { error_code: "auth.csrf_invalid", params: {}, request_id: REQUEST, trace_id: TRACE },
          { status: 403 }
        )
      )
      .mockResolvedValueOnce(new Response("offline", { status: 503 }))
      .mockResolvedValueOnce(envelope({ csrf_token: "fresh" }))
      .mockResolvedValueOnce(envelope(chapter(), 201));
    vi.stubGlobal("fetch", fetchMock);
    const controller = owner(appClient());
    controller.setForm(form());
    controller.selectRule(RULE);
    await controller.submit(() => [rule()]);
    const state = controller.getSnapshot();
    if (state.kind !== "settlement_pending") throw new Error("期望结果未知");
    await controller.continueCreate();
    expect(controller.getSnapshot()).toMatchObject({
      kind: "settlement_pending",
      operation: state.operation
    });
    await controller.continueCreate();
    expect(controller.getSnapshot()).toMatchObject({ kind: "succeeded", operation: state.operation });
    const posts = fetchMock.mock.calls.filter(([url]) => url.endsWith("/chapters"));
    expect(posts).toHaveLength(3);
    for (const [, init] of posts) {
      expect(new Headers(init.headers).get("Idempotency-Key")).toBe(KEY);
      expect(new Headers(init.headers).get("X-Trace-Id")).toBe(TRACE);
      expect(jsonBody(init)).toEqual(state.operation.body);
    }
  });

  it("等待 CSRF 时规则失效，POST 前再次检查并保留表单", async () => {
    const csrf = deferred<Response>();
    const fetchMock = vi.fn((input: string) =>
      input === "/api/auth/csrf" ? csrf.promise : Promise.resolve(envelope(chapter(), 201))
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = owner(appClient());
    controller.setForm(form());
    controller.selectRule(RULE);
    let rows: readonly RuleResource[] = [rule()];
    const pending = controller.submit(() => rows);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/auth/csrf", expect.anything());
    });
    rows = [];
    csrf.resolve(envelope({ csrf_token: "csrf-test" }));
    await pending;
    const state = controller.getSnapshot();
    expect(state.kind).toBe("editing");
    if (state.kind !== "editing") throw new Error("期望编辑态");
    expect(state.form.rule_id).toBe(RULE);
    expect(state.error).toBeInstanceOf(ChapterCreateAuthorityError);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/chapters"))).toHaveLength(0);
  });

  it("等待 CSRF 时同一规则版本变化，不能沿用旧细纲资格发送", async () => {
    const csrf = deferred<Response>();
    const fetchMock = vi.fn((input: string) =>
      input === "/api/auth/csrf" ? csrf.promise : Promise.resolve(envelope(chapter(), 201))
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = owner(appClient());
    controller.setForm(form());
    controller.selectRule(RULE);
    let rows: readonly RuleResource[] = [rule()];
    const pending = controller.submit(() => rows);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/auth/csrf", expect.anything());
    });
    rows = [{ ...rule(VOLUME, PROJECT, ""), revision: 2 }];
    csrf.resolve(envelope({ csrf_token: "csrf-test" }));
    await pending;
    const state = controller.getSnapshot();
    expect(state.kind).toBe("editing");
    if (state.kind !== "editing") throw new Error("期望编辑态");
    expect(state.error).toBeInstanceOf(ChapterCreateAuthorityError);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/chapters"))).toHaveLength(0);
  });

  it("创建已成功但刷新失败时不重新 POST，并保留精确章节 ID", async () => {
    const execute = vi.fn<NonNullable<ChapterCreateDependencies["execute"]>>().mockResolvedValue(chapter());
    const controller = owner(appClient(), {
      execute,
      refreshChapters: () => Promise.reject(new Error("offline"))
    });
    controller.setForm(form());
    await expect(controller.submit()).resolves.toEqual(chapter());
    const state = controller.getSnapshot();
    expect(state.kind).toBe("succeeded");
    if (state.kind !== "succeeded") throw new Error("期望成功态");
    expect(state.chapter.id).toBe(CHAPTER);
    expect(state.refreshError).toBeInstanceOf(Error);
    await controller.submit();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("写前在途章节列表不能充当写后读取，迟到旧页不得覆盖新结果", async () => {
    const old = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(
        envelope([chapter()], 200, { cursor: null, next_cursor: null, limit: 50, has_more: false })
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const wrapper = ({ children }: { children: ReactNode }): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    const list = renderHook(() => useChapterList(PROJECT), { wrapper });
    const controller = owner(client, { execute: () => Promise.resolve(chapter()) });
    try {
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledOnce();
      });
      controller.setForm(form());
      await act(async () => {
        await controller.submit();
      });
      await waitFor(() => {
        expect(list.result.current.chapters).toEqual([chapter()]);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await act(async () => {
        old.resolve(envelope([], 200, { cursor: null, next_cursor: null, limit: 50, has_more: false }));
        await Promise.resolve();
      });
      expect(list.result.current.chapters).toEqual([chapter()]);
    } finally {
      old.resolve(envelope([], 200, { cursor: null, next_cursor: null, limit: 50, has_more: false }));
      list.unmount();
    }
  });

  it("响应身份不符时保持结果未知，不能刷新列表或报告成功", async () => {
    const execute = vi
      .fn<NonNullable<ChapterCreateDependencies["execute"]>>()
      .mockResolvedValue(chapter(VOLUME, OTHER));
    const refreshChapters = vi.fn(() => Promise.resolve());
    const controller = owner(appClient(), { execute, refreshChapters });
    controller.setForm(form());
    await controller.submit();
    expect(controller.getSnapshot().kind).toBe("settlement_pending");
    expect(refreshChapters).not.toHaveBeenCalled();
  });

  it("视图交接保留未知操作，迟到响应不覆盖新 owner 的同键重放", async () => {
    const client = appClient();
    const write = deferred<ChapterResource>();
    const execute = vi.fn<NonNullable<ChapterCreateDependencies["execute"]>>(() => write.promise);
    const first = owner(client, { execute });
    first.setForm(form());
    first.selectRule(RULE);
    const pending = first.submit(() => [rule()]);
    await vi.waitFor(() => {
      expect(execute).toHaveBeenCalledOnce();
    });
    const handoff = first.getHandoff();
    if (handoff?.kind !== "settlement_pending") throw new Error("期望未知结果交接");
    first.dispose();
    await pending;
    const resumedExecute = vi
      .fn<NonNullable<ChapterCreateDependencies["execute"]>>()
      .mockResolvedValue(chapter());
    const resumed = createChapterCreateController(
      PROJECT,
      client,
      {
        execute: resumedExecute,
        refreshChapters: () => Promise.resolve(),
        createKey: () => KEY2
      },
      handoff
    );
    controllers.add(resumed);
    await expect(resumed.continueCreate()).resolves.toEqual(chapter());
    write.resolve(chapter());
    await Promise.resolve();
    expect(resumedExecute.mock.calls[0]?.[1]).toEqual(execute.mock.calls[0]?.[1]);
    expect(resumedExecute.mock.calls[0]?.[2]).toMatchObject({ idempotencyKey: KEY, traceId: TRACE });
    expect(resumed.getSnapshot()).toMatchObject({ kind: "succeeded", chapter: { id: CHAPTER } });
    expect(resumed.getHandoff()).toMatchObject({ kind: "succeeded", chapter: { id: CHAPTER } });
    resumed.startNew();
    expect(resumed.getSnapshot().kind).toBe("editing");
  });

  it("不得把原项目的未结算创建身份交给另一项目", async () => {
    const client = appClient();
    const write = deferred<ChapterResource>();
    const controller = owner(client, { execute: () => write.promise });
    controller.setForm(form());
    const pending = controller.submit();
    await Promise.resolve();
    const handoff = controller.getHandoff();
    if (handoff?.kind !== "settlement_pending") throw new Error("期望未知结果交接");
    expect(() => createChapterCreateController(OTHER, client, {}, handoff)).toThrow(/项目/);
    controller.dispose();
    write.resolve(chapter());
    await pending;
  });

  it("会话轮换后旧请求迟到不能发布成功", async () => {
    const session = createSessionQueryClientOwner(appClient);
    const write = deferred<ChapterResource>();
    const controller = owner(session.getSnapshot().client, { execute: () => write.promise });
    controller.setForm(form());
    const pending = controller.submit();
    await Promise.resolve();
    session.rotateSession();
    write.resolve(chapter());
    await pending;
    expect(controller.getSnapshot().kind).not.toBe("succeeded");
  });
});

describe("Chapter create form", () => {
  it("独立挂载时也展示本次规则读取确认的项目缺失并关闭创建", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error_code: "project.not_found",
            params: {},
            request_id: REQUEST,
            trace_id: TRACE
          }),
          { status: 404, headers: { "content-type": "application/json" } }
        )
      )
    );
    const client = appClient();
    const controller = owner(client);
    controller.setForm(form());
    const view = render(
      createElement(QueryClientProvider, { client }, createElement(ChapterCreateFormView, { controller }))
    );
    try {
      const error = await screen.findByRole("alert");
      expect(error).toHaveTextContent("这本书已不存在，或你暂时无法查看。");
      expect(error).toHaveTextContent("018f0000…0a08");
      expect(error).toHaveTextContent("018f0000…0a07");
      expect(screen.queryByRole("form")).not.toBeInTheDocument();
    } finally {
      view.unmount();
    }
  });

  it("非法章节号和空白标题显示可操作的校验信息且不提交", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(envelope([], 200, { cursor: null, next_cursor: null, limit: 20, has_more: false }))
      )
    );
    const client = appClient();
    const execute = vi.fn<NonNullable<ChapterCreateDependencies["execute"]>>();
    const controller = owner(client, { execute });
    const view = render(
      createElement(QueryClientProvider, { client }, createElement(ChapterCreateFormView, { controller }))
    );
    try {
      fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "0" } });
      expect(screen.getByRole("alert")).toHaveTextContent("章节号必须是 1 至 100000 的整数。");
      expect(screen.getByRole("button", { name: "创建章节" })).toBeDisabled();
      fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
      await screen.findByLabelText("暂不选安排");
      fireEvent.change(screen.getByLabelText("章节标题"), { target: { value: " " } });
      expect(screen.getByRole("alert")).toHaveTextContent("请填写 1 至 120 字的章节标题。");
      fireEvent.submit(screen.getByRole("form", { name: "创建章节" }));
      expect(execute).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it("结果未知时只提示继续确认，不展示诱导另起请求的通用重试文案", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(envelope([], 200, { cursor: null, next_cursor: null, limit: 20, has_more: false }))
      )
    );
    const client = appClient();
    const controller = owner(client, { execute: () => Promise.reject(new TypeError("offline")) });
    const view = render(
      createElement(QueryClientProvider, { client }, createElement(ChapterCreateFormView, { controller }))
    );
    try {
      fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
      fireEvent.change(screen.getByLabelText("章节标题"), { target: { value: "章节标题" } });
      fireEvent.submit(screen.getByRole("form", { name: "创建章节" }));
      await screen.findByRole("button", { name: "查看创建结果" });
      expect(screen.queryByText(/发生未预期错误/)).not.toBeInTheDocument();
      expect(
        screen.getByText("可能已经创建成功。点“查看创建结果”即可确认，填写的内容会保留。")
      ).toBeInTheDocument();
    } finally {
      view.unmount();
    }
  });

  it("规则仍在读取时可明确不选规则创建，发送默认卷空断言", async () => {
    const rules = deferred<Response>();
    const writes: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
        if (input.includes("/rules?")) return rules.promise;
        if (input.endsWith("/chapters")) {
          writes.push(jsonBody(init));
          return Promise.resolve(envelope(chapter(), 201));
        }
        throw new Error("未预期请求");
      })
    );
    const client = appClient();
    const controller = owner(client, { refreshChapters: () => Promise.resolve() });
    const view = render(
      createElement(QueryClientProvider, { client }, createElement(ChapterCreateFormView, { controller }))
    );
    try {
      fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
      fireEvent.change(screen.getByLabelText("章节标题"), { target: { value: "章节标题" } });
      expect(screen.getByLabelText("暂不选安排")).toBeChecked();
      fireEvent.submit(screen.getByRole("form", { name: "创建章节" }));
      await waitFor(() => {
        expect(controller.getSnapshot().kind).toBe("succeeded");
      });
      expect(writes).toEqual([{ chapter_number: 2, title: "章节标题", volume_id: null, rule_id: null }]);
      expect(screen.getByText("章节已创建。可以直接开始写作。")).toBeInTheDocument();
    } finally {
      rules.resolve(envelope([], 200, { cursor: null, next_cursor: null, limit: 20, has_more: false }));
      view.unmount();
    }
  });

  it.each(["原已关联", "选后才关联"])(
    "同号安排%s且关联藏在次页，核实后禁选并允许不选安排创建",
    async (when) => {
      const page = { cursor: null, next_cursor: null, limit: 100, has_more: false };
      const first = deferred<Response>();
      const common = {
        id: TRACE,
        kind: "chapter_plan",
        material_id: RULE,
        revision: 1,
        catalog_revision: 1,
        source: "author",
        created_at: "2026-08-01T00:00:00.000Z",
        restorable: true
      };
      const link = { ...common, id: REQUEST, operation: "link", chapter_id: OTHER, chapter_revision: 1 };
      let retry = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string) => {
          if (input.includes("/rules?")) return envelope([rule()], 200, { ...page, limit: 20 });
          if (input.endsWith("/versions?limit=100")) {
            if (!retry) return first.promise;
            return envelope(
              [
                {
                  ...common,
                  operation: "day_end",
                  chapter_id: null,
                  chapter_revision: null,
                  name: null,
                  snapshot_id: OTHER
                }
              ],
              200,
              { ...page, has_more: true, next_cursor: "next" }
            );
          }
          if (input.endsWith("&cursor=next")) return envelope([link], 200, { ...page, cursor: "next" });
          throw new Error("未预期请求");
        })
      );
      const client = appClient();
      const execute = vi.fn<NonNullable<ChapterCreateDependencies["execute"]>>().mockResolvedValue(chapter());
      if (when === "选后才关联") execute.mockRejectedValueOnce(failure("rule.not_found", 404));
      const controller = owner(client, {
        execute,
        refreshChapters: () => Promise.resolve(),
        createKey: () => (execute.mock.calls.length === 0 ? KEY : KEY2)
      });
      const view = render(
        createElement(QueryClientProvider, { client }, createElement(ChapterCreateFormView, { controller }))
      );
      try {
        fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
        fireEvent.change(screen.getByLabelText("章节标题"), { target: { value: "章节标题" } });
        const choice = await screen.findByLabelText(/使用这份安排/u);
        expect(choice).toBeDisabled();
        if (when === "选后才关联") {
          first.resolve(envelope([], 200, page));
          await waitFor(() => {
            expect(choice).toBeEnabled();
          });
          fireEvent.click(choice);
          retry = true;
          fireEvent.submit(screen.getByRole("form", { name: "创建章节" }));
        } else {
          first.resolve(envelope([{ ...link, material_id: OTHER }], 200, page));
          const button = await screen.findByText("重新核对归属");
          retry = true;
          fireEvent.click(button);
        }
        await screen.findByText("已关联其他章节，不能用于新章。");
        await waitFor(() => {
          expect(controller.getSnapshot().kind).toBe("editing");
        });
        expect(screen.getByLabelText(/使用这份安排/u)).toBeDisabled();
        if (when === "原已关联")
          act(() => {
            controller.selectRule(RULE);
          });
        else expect(controller.getSnapshot().form.rule_id).toBe(RULE);
        fireEvent.submit(screen.getByRole("form", { name: "创建章节" }));
        expect(execute).toHaveBeenCalledTimes(when === "选后才关联" ? 1 : 0);
        fireEvent.click(screen.getByLabelText("暂不选安排"));
        fireEvent.submit(screen.getByRole("form", { name: "创建章节" }));
        await waitFor(() => {
          expect(controller.getSnapshot().kind).toBe("succeeded");
        });
        expect(execute.mock.calls.at(-1)?.[1]).toMatchObject({ rule_id: null, volume_id: null });
      } finally {
        view.unmount();
      }
    }
  );

  it("跨卷同号细纲相同时先区分卷名，分卷暂不可用时仍可不选安排", async () => {
    const secondRule = "018f0000-0000-7000-8000-000000000a11";
    const choices = [rule(), { ...rule(VOLUME2), id: secondRule }];
    const writes: unknown[] = [];
    const catalog = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(envelope({ volumes: [] }))
      .mockResolvedValueOnce(
        envelope({
          catalog_revision: 1,
          story_order_revision: 1,
          numbering: "per_volume",
          chapters: [],
          volumes: [
            { volume_id: VOLUME, volume_number: 1, title: "春山" },
            { volume_id: VOLUME2, volume_number: 2, title: "归途" }
          ]
        })
      );
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit): Promise<Response> => {
        if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
        if (input.includes("/rules?"))
          return Promise.resolve(
            envelope(choices, 200, {
              cursor: null,
              next_cursor: null,
              limit: 20,
              has_more: false
            })
          );
        if (input.endsWith("/catalog?include_volumes=true")) return catalog();
        if (input.includes("/versions?limit=100"))
          return Promise.resolve(
            envelope([], 200, { cursor: null, next_cursor: null, limit: 100, has_more: false })
          );
        if (input.endsWith("/chapters")) {
          writes.push(jsonBody(init));
          return Promise.resolve(envelope(chapter(VOLUME2, PROJECT, "山路"), 201));
        }
        throw new Error("未预期请求");
      })
    );
    const client = appClient();
    const controller = owner(client, { refreshChapters: () => Promise.resolve() });
    const view = render(
      createElement(QueryClientProvider, { client }, createElement(ChapterCreateFormView, { controller }))
    );
    try {
      fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
      fireEvent.change(screen.getByLabelText("章节标题"), { target: { value: "山路" } });
      const retry = await screen.findByRole("button", { name: "重新加载分卷" });
      expect(screen.getByLabelText("暂不选安排")).toBeChecked();
      expect(screen.getByRole("button", { name: "创建章节" })).toBeEnabled();
      for (const choice of screen.getAllByRole("radio", { name: /使用这份安排/u }))
        expect(choice).toBeDisabled();
      fireEvent.click(retry);
      const second = await screen.findByLabelText(/第2卷「归途」/u);
      await waitFor(() => expect(second).toBeEnabled());
      expect(screen.getByLabelText(/第1卷「春山」/u)).not.toBeChecked();
      expect(view.container).not.toHaveTextContent(VOLUME2);
      fireEvent.click(second);
      fireEvent.submit(screen.getByRole("form", { name: "创建章节" }));
      await waitFor(() => {
        expect(writes).toHaveLength(1);
      });
      expect(writes[0]).toMatchObject({ chapter_number: 2, volume_id: VOLUME2, rule_id: secondRule });
      await waitFor(() => {
        expect(controller.getSnapshot().kind).toBe("succeeded");
      });
    } finally {
      view.unmount();
    }
  });

  it("按章节选择权威规则后发送其真实卷，页面不导航或插入临时行", async () => {
    const writes: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
        if (input.includes("/versions?limit=100"))
          return Promise.resolve(
            envelope([], 200, { cursor: null, next_cursor: null, limit: 100, has_more: false })
          );
        if (input.includes("/rules?"))
          return Promise.resolve(
            envelope([rule(VOLUME2)], 200, { cursor: null, next_cursor: null, limit: 20, has_more: false })
          );
        if (input.endsWith("/chapters")) {
          if (typeof init?.body !== "string") throw new Error("写请求缺少 JSON body");
          writes.push(init.body);
          return Promise.resolve(envelope(chapter(VOLUME2), 201));
        }
        throw new Error("未预期请求");
      })
    );
    const client = appClient();
    const controller = owner(client, { refreshChapters: () => Promise.resolve() });
    const view = render(
      createElement(QueryClientProvider, { client }, createElement(ChapterCreateFormView, { controller }))
    );
    try {
      fireEvent.change(screen.getByLabelText("章节号"), { target: { value: "2" } });
      fireEvent.change(screen.getByLabelText("章节标题"), { target: { value: "章节标题" } });
      const choice = await screen.findByLabelText("使用这份安排");
      await waitFor(() => {
        expect(choice).toBeEnabled();
      });
      fireEvent.click(choice);
      fireEvent.submit(screen.getByRole("form", { name: "创建章节" }));
      await waitFor(() => {
        expect(controller.getSnapshot().kind).toBe("succeeded");
      });
      expect(writes).toHaveLength(1);
      expect(JSON.parse(writes[0] ?? "") as unknown).toEqual({
        chapter_number: 2,
        title: "章节标题",
        volume_id: VOLUME2,
        rule_id: RULE
      });
      expect(client.getQueryData(qk.chapters(PROJECT))).toBeUndefined();
      expect(window.location.pathname).toBe("/");
    } finally {
      view.unmount();
    }
  });
});
