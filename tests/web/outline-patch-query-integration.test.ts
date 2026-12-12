/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲创建与 PATCH 均通过权威树 query 完成写后收敛。
 */

import type { OutlineNodeResource } from "@narrative-maestro/shared";
import { afterEach, expect, it, vi } from "vitest";

import { readFreshOutlineTree } from "../../apps/web/src/features/outline/tree-refresh.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createOutlineTreeQueryOptions } from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  createOutlineCreateController,
  emptyOutlineCreateForm
} from "../../apps/web/src/features/outline/create-controller.ts";
import { createOutlinePatchController } from "../../apps/web/src/features/outline/patch-controller.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000901";
const NODE = "018f0000-0000-7000-8000-000000000902";
const REQUEST = "018f0000-0000-7000-8000-000000000903";
const TRACE = "018f0000-0000-7000-8000-000000000904";
const KEY = parseIdempotencyKey("outline.create:018f0000-0000-7000-8000-000000000905");

function resource(title: string, revision: number): OutlineNodeResource {
  return {
    id: NODE,
    project_id: PROJECT,
    parent_id: null,
    order_index: 0,
    node_type: "act",
    title,
    body: "",
    metadata: {},
    revision
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
});

it("超时取消实际 HTTP 读取，重试替代挂起的 GET", async () => {
  const client = createAppQueryClient("server");
  const signals: AbortSignal[] = [];
  const tree = { project_id: PROJECT, nodes: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, options: RequestInit) => {
      const signal = options.signal;
      if (!signal) throw new Error("实际请求缺少 signal");
      signals.push(signal);
      if (signals.length === 3)
        return Promise.resolve(
          new Response(JSON.stringify({ data: tree, meta: { request_id: REQUEST, trace_id: TRACE } }), {
            headers: { "content-type": "application/json" }
          })
        );
      return new Promise<Response>((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("已取消", "AbortError"));
          },
          {
            once: true
          }
        );
      });
    })
  );
  try {
    const a = new AbortController(),
      b = new AbortController();
    const first = readFreshOutlineTree(client, PROJECT, a.signal).catch(() => undefined);
    await vi.waitFor(() => {
      expect(signals).toHaveLength(1);
    });
    const second = readFreshOutlineTree(client, PROJECT, b.signal).catch(() => undefined);
    await vi.waitFor(() => {
      expect(signals).toHaveLength(2);
    });
    expect(signals[0]?.aborted).toBe(true);
    a.abort();
    expect(signals[1]?.aborted).toBe(false);
    b.abort();
    await second;
    expect(signals[1]?.aborted).toBe(true);
    expect(await readFreshOutlineTree(client, PROJECT, new AbortController().signal)).toEqual(tree);
    await first;
    expect(client.getQueryState(qk.outlineTree(PROJECT))?.fetchStatus).toBe("idle");
  } finally {
    client.clear();
  }
});

it("无活跃观察者时取消重读，不能把回滚的旧树当作已提交的刷新", async () => {
  const client = createAppQueryClient("server");
  const queryKey = qk.outlineTree(PROJECT);
  const tree = { project_id: PROJECT, nodes: [] };
  client.setQueryData(queryKey, tree);
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const read = vi.fn(() => pending);
  vi.stubGlobal("fetch", read);
  try {
    const result = readFreshOutlineTree(client, PROJECT, new AbortController().signal);
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledOnce();
    });
    const rejected = expect(result).rejects.toBeInstanceOf(Error);
    await client.cancelQueries({ queryKey, exact: true });
    await rejected;
    expect(client.getQueryState(queryKey)).toMatchObject({
      data: tree,
      isInvalidated: true,
      fetchStatus: "idle"
    });
  } finally {
    finish(new Response(null, { status: 503 }));
    client.clear();
  }
});

it("无活跃观察者时 PATCH 成功后仍读取最新树", async () => {
  const current = resource("新标题", 2);
  const tree = { project_id: PROJECT, nodes: [{ ...current, children: [] }] };
  const fetchMock = vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify({ data: tree, meta: { request_id: REQUEST, trace_id: TRACE } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    )
  );
  vi.stubGlobal("fetch", fetchMock);
  const client = createAppQueryClient("server");
  client.setQueryData(qk.outlineTree(PROJECT), {
    project_id: PROJECT,
    nodes: [{ ...resource("旧标题", 1), children: [] }]
  });
  const owner = createOutlinePatchController(PROJECT, resource("旧标题", 1), client, {
    execute: () => Promise.resolve(current),
    createTraceId: () => TRACE
  });
  try {
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("初始状态非法");
    owner.setForm({ ...state.form, title: "新标题" });
    await owner.submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toEqual(tree);
  } finally {
    owner.dispose();
    client.clear();
  }
});

it("没有缓存时创建成功后仍读取最新树", async () => {
  const current = resource("新标题", 1);
  const tree = { project_id: PROJECT, nodes: [{ ...current, children: [] }] };
  const fetchMock = vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify({ data: tree, meta: { request_id: REQUEST, trace_id: TRACE } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    )
  );
  vi.stubGlobal("fetch", fetchMock);
  const client = createAppQueryClient("server");
  const owner = createOutlineCreateController(PROJECT, client, {
    execute: () => Promise.resolve(current),
    createKey: () => KEY,
    createTraceId: () => TRACE
  });
  try {
    owner.setForm({ ...emptyOutlineCreateForm(), title: "新标题" });
    await owner.submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toEqual(tree);
  } finally {
    owner.dispose();
    client.clear();
  }
});

it("无观察者的旧在途读取结算后，PATCH 必须再读取写后树", async () => {
  const oldTree = { project_id: PROJECT, nodes: [{ ...resource("旧标题", 1), children: [] }] };
  const current = resource("新标题", 2);
  const freshTree = { project_id: PROJECT, nodes: [{ ...current, children: [] }] };
  let resolveOld: ((value: typeof oldTree) => void) | undefined;
  const oldRead = new Promise<typeof oldTree>((resolve) => {
    resolveOld = resolve;
  });
  const fetchMock = vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify({ data: freshTree, meta: { request_id: REQUEST, trace_id: TRACE } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    )
  );
  vi.stubGlobal("fetch", fetchMock);
  const client = createAppQueryClient("server");
  const reading = client.query(
    createOutlineTreeQueryOptions(
      PROJECT,
      () => oldRead,
      () => TRACE
    )
  );
  const execute = vi.fn(() => Promise.resolve(current));
  const owner = createOutlinePatchController(PROJECT, resource("旧标题", 1), client, {
    execute,
    createTraceId: () => TRACE
  });
  try {
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("初始状态非法");
    owner.setForm({ ...state.form, title: "新标题" });
    const pending = owner.submit();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    resolveOld?.(oldTree);
    await reading.catch(() => undefined);
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toEqual(freshTree);
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    owner.dispose();
    client.clear();
  }
});

it("PATCH 结果未知时通过真实 query wrapper GET 项目树，对账目标值且不自动重发", async () => {
  const current = resource("新标题", 2);
  const body = {
    data: { project_id: PROJECT, nodes: [{ ...current, children: [] }] },
    meta: { request_id: REQUEST, trace_id: TRACE }
  };
  const fetchMock = vi.fn((input: string) => {
    expect(input).toBe(`/api/v1/projects/${PROJECT}/outline`);
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  const execute = vi.fn(() => Promise.reject(new TypeError("PATCH 响应丢失")));
  const client = createAppQueryClient("server");
  const oldTree = { project_id: PROJECT, nodes: [{ ...resource("旧标题", 1), children: [] }] };
  client.setQueryData(qk.outlineTree(PROJECT), oldTree);
  const owner = createOutlinePatchController(PROJECT, resource("旧标题", 1), client, {
    execute,
    createTraceId: () => TRACE
  });
  try {
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("初始状态非法");
    owner.setForm({ ...state.form, title: "新标题" });
    await expect(owner.submit()).resolves.toEqual(current);
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "observed" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/v1/projects/${PROJECT}/outline`);
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toEqual(body.data);
  } finally {
    owner.dispose();
    client.clear();
  }
});
