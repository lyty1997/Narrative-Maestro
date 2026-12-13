// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲 GET、项目隔离、共享重试与树节点身份投影。
 */

import type { OutlineTreeNodeResource, OutlineTreeResponse } from "@narrative-maestro/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement, useState, type PropsWithChildren, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { ApiClientContractError, ApiError } from "../../apps/web/src/api/client.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import {
  createOutlineTreeQueryOptions,
  outlineTreeRequestFromQueryKey,
  type QueryOperationContext
} from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { ApiPreResponseNetworkError } from "../../apps/web/src/api/transport-errors.ts";
import { fetchOutlineTree, OutlineTreeContractError } from "../../apps/web/src/features/outline/api.ts";
import { OutlineTree } from "../../apps/web/src/features/outline/outline-tree.tsx";
import { useOutlineTree } from "../../apps/web/src/features/outline/use-outline-tree.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000301";
const TRACE_ID = "018f0000-0000-7000-8000-000000000302";
const PROJECT_A = "018f0000-0000-7000-8000-000000000303";
const PROJECT_B = "018f0000-0000-7000-8000-000000000304";
const ID = (index: number): string => `018f0000-0000-7000-8000-${String(index).padStart(12, "0")}`;
const clients = new Set<ReturnType<typeof createAppQueryClient>>();

function node(
  index: number,
  parent: number | null,
  order: number,
  children: OutlineTreeNodeResource[] = [],
  projectId = PROJECT_A
): OutlineTreeNodeResource {
  return {
    id: ID(index),
    project_id: projectId,
    parent_id: parent === null ? null : ID(parent),
    order_index: order,
    node_type: "act",
    title: `节点 ${index}`,
    body: "",
    metadata: {},
    revision: 1,
    children
  };
}

function tree(): OutlineTreeResponse {
  return {
    project_id: PROJECT_A,
    nodes: [node(1, null, 0, [node(2, 1, 0, [node(3, 2, 0)]), node(4, 1, 1)]), node(5, null, 1)]
  };
}

function success(data: unknown): Response {
  return new Response(JSON.stringify({ data, meta: { request_id: REQUEST_ID, trace_id: TRACE_ID } }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function appClient(): ReturnType<typeof createAppQueryClient> {
  const client = createAppQueryClient("browser");
  clients.add(client);
  return client;
}

function wrapperFor(client: ReturnType<typeof createAppQueryClient>) {
  return ({ children }: PropsWithChildren): ReactElement =>
    createElement(QueryClientProvider, { client }, children);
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
  clients.forEach((client) => {
    client.clear();
  });
  clients.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("Outline tree GET 和 query", () => {
  it("使用 shared schema 接收空树与三层树，并发送无写身份的项目 GET", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success({ project_id: PROJECT_A, nodes: [] }))
      .mockResolvedValueOnce(success(tree()));
    vi.stubGlobal("fetch", fetchMock);
    const context = { signal: new AbortController().signal, traceId: TRACE_ID };
    await expect(fetchOutlineTree({ project_id: PROJECT_A }, context)).resolves.toEqual({
      project_id: PROJECT_A,
      nodes: []
    });
    await expect(fetchOutlineTree({ project_id: PROJECT_A }, context)).resolves.toEqual(tree());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(path).toBe(`/api/v1/projects/${PROJECT_A}/outline`);
    expect(init).toMatchObject({ method: "GET", credentials: "include" });
    expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.has("Idempotency-Key")).toBe(false);
    expect(headers.has("X-CSRF-Token")).toBe(false);
    expect(headers.get("X-Trace-Id")).toBe(TRACE_ID);
  });

  it("拒绝响应项目不符、重复节点和错误的 query key", async () => {
    const broken = tree();
    const root = broken.nodes[0];
    if (root === undefined) throw new Error("fixture 缺少根节点");
    broken.nodes.push(root);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(success({ project_id: PROJECT_B, nodes: [] }))
        .mockResolvedValueOnce(success(broken))
    );
    const context = { signal: new AbortController().signal, traceId: TRACE_ID };
    await expect(fetchOutlineTree({ project_id: PROJECT_A }, context)).rejects.toBeInstanceOf(
      OutlineTreeContractError
    );
    await expect(fetchOutlineTree({ project_id: PROJECT_A }, context)).rejects.toBeInstanceOf(
      ApiClientContractError
    );
    expect(outlineTreeRequestFromQueryKey(qk.outlineTree(PROJECT_A))).toEqual({ project_id: PROJECT_A });
    expect(() => outlineTreeRequestFromQueryKey(qk.project(PROJECT_A))).toThrow();
    expect(() => outlineTreeRequestFromQueryKey(["outline", "tree", ""])).toThrow();
  });

  it("切换项目后在新响应到达前不展示旧树，两个缓存保持隔离", async () => {
    let resolveB: ((response: Response) => void) | undefined;
    const responseB = new Promise<Response>((resolve) => {
      resolveB = resolve;
    });
    const fetchMock = vi.fn((url: string) =>
      url.includes(PROJECT_A) ? Promise.resolve(success(tree())) : responseB
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, rerender } = renderHook(({ projectId }) => useOutlineTree(projectId), {
      initialProps: { projectId: PROJECT_A },
      wrapper: wrapperFor(client)
    });
    await waitFor(() => {
      expect(result.current.data?.project_id).toBe(PROJECT_A);
    });
    const oldRefresh = result.current.refetch;
    rerender({ projectId: PROJECT_B });
    expect(result.current.data).toBeUndefined();
    act(() => {
      resolveB?.(success({ project_id: PROJECT_B, nodes: [] }));
    });
    await waitFor(() => {
      expect(result.current.data?.project_id).toBe(PROJECT_B);
    });
    expect(client.getQueryData(qk.outlineTree(PROJECT_A))).toEqual(tree());
    expect(client.getQueryData(qk.outlineTree(PROJECT_B))).toEqual({ project_id: PROJECT_B, nodes: [] });
    await expect(oldRefresh()).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("切项目后旧请求才返回时，旧项目数据不会出现在新 query", async () => {
    let resolveA: ((response: Response) => void) | undefined;
    const responseA = new Promise<Response>((resolve) => {
      resolveA = resolve;
    });
    const fetchMock = vi.fn((url: string) =>
      url.includes(PROJECT_A) ? responseA : Promise.resolve(success({ project_id: PROJECT_B, nodes: [] }))
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, rerender } = renderHook(({ projectId }) => useOutlineTree(projectId), {
      initialProps: { projectId: PROJECT_A },
      wrapper: wrapperFor(client)
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    rerender({ projectId: PROJECT_B });
    await waitFor(() => {
      expect(result.current.data?.project_id).toBe(PROJECT_B);
    });
    await act(async () => {
      resolveA?.(success(tree()));
      await Promise.resolve();
    });
    expect(result.current.data).toEqual({ project_id: PROJECT_B, nodes: [] });
    expect(client.getQueryData(qk.outlineTree(PROJECT_B))).toEqual({ project_id: PROJECT_B, nodes: [] });
  });

  it("只按统一策略重试 response 前网络错误，同次重试复用 trace；HTTP 错误不重试", async () => {
    const client = appClient();
    const seen: QueryOperationContext[] = [];
    const fetcher = vi.fn((_request: { readonly project_id: string }, context: QueryOperationContext) => {
      seen.push(context);
      return seen.length === 1
        ? Promise.reject(new ApiPreResponseNetworkError(new TypeError("offline")))
        : Promise.resolve(tree());
    });
    const options = createOutlineTreeQueryOptions(PROJECT_A, fetcher, () => TRACE_ID);
    await expect(client.query({ ...options, retryDelay: 0 })).resolves.toEqual(tree());
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);

    const errorResponse = new Response(
      JSON.stringify({
        error_code: "project.not_found",
        params: {},
        request_id: REQUEST_ID,
        trace_id: TRACE_ID
      }),
      { status: 404, headers: { "content-type": "application/json" } }
    );
    const httpFetch = vi.fn().mockResolvedValue(errorResponse);
    vi.stubGlobal("fetch", httpFetch);
    await expect(
      client.query({
        ...createOutlineTreeQueryOptions(PROJECT_B, fetchOutlineTree),
        retryDelay: 0
      })
    ).rejects.toBeInstanceOf(ApiError);
    expect(httpFetch).toHaveBeenCalledTimes(1);
  });
});

describe("Outline tree 投影", () => {
  it("经 hook 的三层树完整按原有 children 顺序呈现，空树也是成功", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(success(tree()))
      .mockResolvedValueOnce(success({ project_id: PROJECT_B, nodes: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const { result, rerender } = renderHook(({ projectId }) => useOutlineTree(projectId), {
      initialProps: { projectId: PROJECT_A },
      wrapper: wrapperFor(client)
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    const nodes = result.current.data?.nodes;
    if (nodes === undefined) throw new Error("缺少树数据");
    const view = render(createElement(OutlineTree, { nodes, renderNode: (item) => item.title }));
    const items = Array.from(view.container.querySelectorAll("li"));
    expect(items.map((item) => item.textContent)).toEqual(["节点 1", "节点 2", "节点 3", "节点 4", "节点 5"]);
    expect(items.map((item) => item.getAttribute("aria-level"))).toEqual(["1", "2", "3", "2", "1"]);
    expect(items.map((item) => item.getAttribute("aria-posinset"))).toEqual(["1", "1", "1", "2", "2"]);
    expect(items.map((item) => item.getAttribute("aria-setsize"))).toEqual(["2", "2", "1", "2", "2"]);
    rerender({ projectId: PROJECT_B });
    await waitFor(() => {
      expect(result.current.data?.project_id).toBe(PROJECT_B);
    });
    expect(result.current.isSuccess).toBe(true);
    expect(result.current.data?.nodes).toEqual([]);
  });

  it("2500 层合法树可完整渲染和卸载，保留最深层级", () => {
    let children: OutlineTreeNodeResource[] = [];
    for (let index = 2500; index >= 1; index -= 1) {
      children = [node(index, index === 1 ? null : index - 1, 0, children)];
    }
    const view = render(createElement(OutlineTree, { nodes: children, renderNode: (item) => item.title }));
    const items = view.container.querySelectorAll("li");
    expect(items).toHaveLength(2500);
    expect(items[2499]?.textContent).toBe("第 2500 层 · 节点 2500");
    expect(items[2499]?.getAttribute("aria-level")).toBe("2500");
    view.unmount();
    expect(view.container.querySelectorAll("li")).toHaveLength(0);
  }, 20_000);

  it("同级节点 order 变化时 React 状态随稳定 ID 而不是位置移动", () => {
    function StatefulNode({ item }: { readonly item: OutlineTreeNodeResource }): ReactElement {
      const [count, setCount] = useState(0);
      return createElement(
        "button",
        {
          onClick: () => {
            setCount(count + 1);
          }
        },
        `${item.title}: ${count}`
      );
    }
    const renderNode = (item: OutlineTreeNodeResource): ReactElement => createElement(StatefulNode, { item });
    const view = render(
      createElement(OutlineTree, { nodes: [node(1, null, 0), node(2, null, 1)], renderNode })
    );
    fireEvent.click(screen.getByRole("button", { name: "节点 1: 0" }));
    view.rerender(createElement(OutlineTree, { nodes: [node(1, null, 0), node(2, null, 0)], renderNode }));
    expect(screen.getByRole("button", { name: "节点 1: 1" })).toBeTruthy();
    view.rerender(createElement(OutlineTree, { nodes: [node(2, null, 0), node(1, null, 1)], renderNode }));
    expect(screen.getByRole("button", { name: "节点 1: 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "节点 2: 0" })).toBeTruthy();
  });
});
