/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲创建 typed POST 的身份、请求快照与成功响应归属。
 */

import { OutlineCreateRequestSchema } from "@narrative-maestro/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import {
  OutlineCreateResponseError,
  submitOutlineCreate
} from "../../apps/web/src/features/outline/create-api.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000501";
const OTHER = "018f0000-0000-7000-8000-000000000502";
const NODE = "018f0000-0000-7000-8000-000000000503";
const PARENT = "018f0000-0000-7000-8000-000000000504";
const REQUEST = "018f0000-0000-7000-8000-000000000505";
const TRACE = "018f0000-0000-7000-8000-000000000506";
const KEY = parseIdempotencyKey("outline.create:018f0000-0000-7000-8000-000000000507");

function envelope(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data, meta: { request_id: REQUEST, trace_id: TRACE } }), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function node(projectId = PROJECT, parentId: string | null = null) {
  return {
    id: NODE,
    project_id: projectId,
    parent_id: parentId,
    order_index: 0,
    node_type: "act",
    title: "根",
    body: "",
    metadata: {},
    revision: 1
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
});

describe("Outline create typed endpoint", () => {
  it("断网后显式 replay 使用相同 key、trace 和 body，并接收根节点", async () => {
    const calls: { input: string; init: RequestInit | undefined }[] = [];
    const fetchMock = vi.fn((input: string, init?: RequestInit) => {
      calls.push({ input, init });
      if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
      if (calls.filter((call) => call.input.endsWith("/outlines")).length === 1) {
        return Promise.reject(new TypeError("连接中断"));
      }
      return Promise.resolve(envelope(node(), 201));
    });
    vi.stubGlobal("fetch", fetchMock);
    const body = OutlineCreateRequestSchema.parse({ title: "根", node_type: "act", metadata: { a: 1 } });
    const identity = { idempotencyKey: KEY, traceId: TRACE };
    await expect(submitOutlineCreate(PROJECT, body, identity, () => undefined)).rejects.toThrow();
    await expect(submitOutlineCreate(PROJECT, body, identity, () => undefined)).resolves.toEqual(node());
    const writes = calls.filter((call) => call.input.endsWith("/outlines"));
    expect(writes).toHaveLength(2);
    expect(writes[0]?.input).toBe(`/api/v1/projects/${PROJECT}/outlines`);
    expect(writes[0]?.init?.body).toBe(writes[1]?.init?.body);
    for (const call of writes) {
      const headers = new Headers(call.init?.headers);
      expect(headers.get("Idempotency-Key")).toBe(KEY);
      expect(headers.get("X-Trace-Id")).toBe(TRACE);
      expect(headers.get("X-CSRF-Token")).toBe("csrf-test");
    }
  });

  it("拒绝不同项目或父节点的成功响应，并禁止其他 scope 的 key", async () => {
    const replies = [
      envelope({ csrf_token: "csrf-test" }),
      envelope(node(OTHER), 201),
      envelope(node(PROJECT, null), 201)
    ];
    const fetchMock = vi.fn(() => {
      const response = replies.shift();
      if (response === undefined) throw new Error("多余请求");
      return Promise.resolve(response);
    });
    vi.stubGlobal("fetch", fetchMock);
    const root = OutlineCreateRequestSchema.parse({ title: "根", node_type: "act" });
    const child = OutlineCreateRequestSchema.parse({ title: "子", node_type: "act", parent_id: PARENT });
    const identity = { idempotencyKey: KEY, traceId: TRACE };
    await expect(submitOutlineCreate(PROJECT, root, identity, () => undefined)).rejects.toBeInstanceOf(
      OutlineCreateResponseError
    );
    await expect(submitOutlineCreate(PROJECT, child, identity, () => undefined)).rejects.toBeInstanceOf(
      OutlineCreateResponseError
    );
    const wrong = parseIdempotencyKey("project.create:018f0000-0000-7000-8000-000000000508");
    await expect(
      submitOutlineCreate(PROJECT, root, { ...identity, idempotencyKey: wrong }, () => undefined)
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
