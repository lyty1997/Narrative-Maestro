/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲 PATCH 的出站字段、无幂等身份及响应归属。
 */

import type { OutlinePatchRequest } from "@narrative-maestro/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import type { RequestContext } from "../../apps/web/src/api/client.ts";
import {
  OutlinePatchResponseError,
  submitOutlinePatch
} from "../../apps/web/src/features/outline/patch-api.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000801";
const OTHER = "018f0000-0000-7000-8000-000000000802";
const NODE = "018f0000-0000-7000-8000-000000000803";
const REQUEST = "018f0000-0000-7000-8000-000000000804";
const TRACE = "018f0000-0000-7000-8000-000000000805";

function envelope(data: unknown): Response {
  return new Response(JSON.stringify({ data, meta: { request_id: REQUEST, trace_id: TRACE } }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function node(projectId = PROJECT) {
  return {
    id: NODE,
    project_id: projectId,
    parent_id: null,
    order_index: 0,
    node_type: "act",
    title: "新标题",
    body: "",
    metadata: {},
    revision: 2
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
});

describe("Outline PATCH typed endpoint", () => {
  it("只携带 revision 和允许字段、CSRF 与 trace，不携带 key", async () => {
    const calls: { input: string; init: RequestInit | undefined }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        calls.push({ input, init });
        return Promise.resolve(
          input === "/api/auth/csrf" ? envelope({ csrf_token: "csrf-test" }) : envelope(node())
        );
      })
    );
    const body: OutlinePatchRequest = { revision: 1, title: "新标题" };
    await expect(
      submitOutlinePatch(PROJECT, NODE, body, { traceId: TRACE }, () => undefined)
    ).resolves.toEqual(node());
    const write = calls[1];
    expect(write?.input).toBe(`/api/v1/outlines/${NODE}`);
    expect(write?.init).toMatchObject({
      method: "PATCH",
      credentials: "include",
      body: JSON.stringify(body)
    });
    const headers = new Headers(write?.init?.headers);
    expect(headers.get("X-CSRF-Token")).toBe("csrf-test");
    expect(headers.get("X-Trace-Id")).toBe(TRACE);
    expect(headers.has("Idempotency-Key")).toBe(false);
  });

  it.each(["parent_id", "node_type", "tenant_id", "user_id"])("禁止伪造字段 %s", async (field) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const forged = { revision: 1, [field]: "伪造" } as unknown as OutlinePatchRequest;
    await expect(
      submitOutlinePatch(PROJECT, NODE, forged, { traceId: TRACE }, () => undefined)
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("禁止 key，且不接受错误项目的成功响应", async () => {
    const calls = [envelope({ csrf_token: "csrf-test" }), envelope(node(OTHER))];
    const fetchMock = vi.fn(() => {
      const response = calls.shift();
      if (response === undefined) throw new Error("多余请求");
      return Promise.resolve(response);
    });
    vi.stubGlobal("fetch", fetchMock);
    const context = { traceId: TRACE, idempotencyKey: "outline.delete:forged" } as unknown as RequestContext;
    await expect(
      submitOutlinePatch(PROJECT, NODE, { revision: 1 }, context, () => undefined)
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(
      submitOutlinePatch(PROJECT, NODE, { revision: 1 }, { traceId: TRACE }, () => undefined)
    ).rejects.toBeInstanceOf(OutlinePatchResponseError);
  });
});
