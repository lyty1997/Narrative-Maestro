/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实前端 transport 和 QueryClient 验证大纲删除的对账与缓存收敛。
 */

import type { OutlineTreeNodeResource } from "@narrative-maestro/shared";
import { afterEach, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createOutlineDeleteController } from "../../apps/web/src/features/outline/delete-controller.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000c01";
const NODE = "018f0000-0000-7000-8000-000000000c02";
const SIBLING = "018f0000-0000-7000-8000-000000000c03";
const CHILD = "018f0000-0000-7000-8000-000000000c07";
const TRACE = "018f0000-0000-7000-8000-000000000c04";
const REQUEST = "018f0000-0000-7000-8000-000000000c05";
const KEY = parseIdempotencyKey("outline.delete:018f0000-0000-7000-8000-000000000c06");

function node(id: string, order: number): OutlineTreeNodeResource {
  return {
    id,
    project_id: PROJECT,
    parent_id: null,
    order_index: order,
    node_type: "act",
    title: id === NODE ? "删除目标" : "同级节点",
    body: "",
    metadata: {},
    revision: 1,
    children: []
  };
}

function envelope(data: unknown): Response {
  return new Response(JSON.stringify({ data, meta: { request_id: REQUEST, trace_id: TRACE } }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
});

it("删除成功后等待权威 GET，再替换旧树并保留同级节点", async () => {
  const client = createAppQueryClient("server");
  const target = node(NODE, 0);
  const sibling = node(SIBLING, 1);
  const initial = { project_id: PROJECT, nodes: [target, sibling] };
  const fresh = { project_id: PROJECT, nodes: [sibling] };
  client.setQueryData(qk.outlineTree(PROJECT), initial);
  let resolveRead: ((response: Response) => void) | undefined;
  let announceRead: (() => void) | undefined;
  const reading = new Promise<Response>((resolve) => {
    resolveRead = resolve;
  });
  const readStarted = new Promise<void>((resolve) => {
    announceRead = resolve;
  });
  const fetchMock = vi.fn((input: string) => {
    if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
    if (input === `/api/v1/outlines/${NODE}/delete`)
      return Promise.resolve(envelope({ deleted: true, outline_id: NODE, revision: 2 }));
    if (input === `/api/v1/projects/${PROJECT}/outline`) {
      announceRead?.();
      return reading;
    }
    throw new Error(`意外请求：${input}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const owner = createOutlineDeleteController(PROJECT, NODE, client, {
    createKey: () => KEY,
    createTraceId: () => TRACE
  });
  try {
    const pending = owner.confirm(target);
    await readStarted;
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toBe(initial);
    resolveRead?.(envelope(fresh));
    await pending;
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toEqual(fresh);
    expect(owner.getSnapshot()).toMatchObject({
      kind: "succeeded",
      evidence: "response",
      refreshError: null
    });
  } finally {
    owner.dispose();
    client.clear();
  }
});

it("网络未知后先读树，显式继续时两个 POST 的 key、trace 和 body 完全一致", async () => {
  const client = createAppQueryClient("server");
  const target = node(NODE, 0);
  const present = { project_id: PROJECT, nodes: [target] };
  const absent = { project_id: PROJECT, nodes: [] };
  client.setQueryData(qk.outlineTree(PROJECT), present);
  const writes: { headers: Headers; body: BodyInit | null | undefined }[] = [];
  let reads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
      if (input === `/api/v1/outlines/${NODE}/delete`) {
        writes.push({ headers: new Headers(init?.headers), body: init?.body });
        if (writes.length === 1) return Promise.reject(new TypeError("响应丢失"));
        return Promise.resolve(envelope({ deleted: true, outline_id: NODE, revision: 2 }));
      }
      if (input === `/api/v1/projects/${PROJECT}/outline`) {
        reads += 1;
        return Promise.resolve(envelope(reads === 1 ? present : absent));
      }
      throw new Error(`意外请求：${input}`);
    })
  );
  const owner = createOutlineDeleteController(PROJECT, NODE, client, {
    createKey: () => KEY,
    createTraceId: () => TRACE
  });
  try {
    await owner.confirm(target);
    expect(owner.getSnapshot().kind).toBe("settlement_pending");
    expect(writes).toHaveLength(1);
    await owner.continueDelete();
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "response" });
    expect(reads).toBe(2);
    expect(writes).toHaveLength(2);
    expect(writes.map((write) => write.headers.get("Idempotency-Key"))).toEqual([KEY, KEY]);
    expect(writes.map((write) => write.headers.get("X-Trace-Id"))).toEqual([TRACE, TRACE]);
    expect(writes.map((write) => write.body)).toEqual(['{"revision":1}', '{"revision":1}']);
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toEqual(absent);
  } finally {
    owner.dispose();
    client.clear();
  }
});

it("服务端新增 child 后拒绝删除，权威读取保留父子与同级节点", async () => {
  const client = createAppQueryClient("server");
  const target = node(NODE, 0);
  const sibling = node(SIBLING, 1);
  const child = { ...node(CHILD, 0), parent_id: NODE };
  const initial = { project_id: PROJECT, nodes: [target, sibling] };
  const fresh = { project_id: PROJECT, nodes: [{ ...target, children: [child] }, sibling] };
  client.setQueryData(qk.outlineTree(PROJECT), initial);
  const writes: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
      if (input === `/api/v1/outlines/${NODE}/delete`) {
        if (typeof init?.body !== "string") throw new Error("删除请求缺少 JSON body");
        writes.push(init.body);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error_code: "outline.has_children",
              params: { outline_id: NODE },
              request_id: REQUEST,
              trace_id: TRACE
            }),
            { status: 409, headers: { "content-type": "application/json" } }
          )
        );
      }
      if (input === `/api/v1/projects/${PROJECT}/outline`) return Promise.resolve(envelope(fresh));
      throw new Error(`意外请求：${input}`);
    })
  );
  const owner = createOutlineDeleteController(PROJECT, NODE, client, {
    createKey: () => KEY,
    createTraceId: () => TRACE
  });
  try {
    await owner.confirm(target);
    expect(owner.getSnapshot()).toMatchObject({ kind: "has_children", readError: null });
    expect(client.getQueryData(qk.outlineTree(PROJECT))).toEqual(fresh);
    await owner.continueDelete();
    expect(writes).toEqual(['{"revision":1}']);
  } finally {
    owner.dispose();
    client.clear();
  }
});
