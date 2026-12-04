/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲删除命令的稳定身份、请求字段和响应修订。
 */

import type { OutlineDeleteRequest } from "@narrative-maestro/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import {
  OutlineDeleteResponseError,
  submitOutlineDelete
} from "../../apps/web/src/features/outline/delete-api.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000a01";
const NODE = "018f0000-0000-7000-8000-000000000a02";
const OTHER = "018f0000-0000-7000-8000-000000000a03";
const TRACE = "018f0000-0000-7000-8000-000000000a04";
const REQUEST = "018f0000-0000-7000-8000-000000000a05";
const KEY = parseIdempotencyKey("outline.delete:018f0000-0000-7000-8000-000000000a06");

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

describe("Outline delete typed endpoint", () => {
  it("POST 只携带 revision、CSRF 与冻结的操作身份", async () => {
    const calls: { input: string; init: RequestInit | undefined }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        calls.push({ input, init });
        return Promise.resolve(
          input === "/api/auth/csrf"
            ? envelope({ csrf_token: "csrf-test" })
            : envelope({ deleted: true, outline_id: NODE, revision: 2 })
        );
      })
    );
    await expect(
      submitOutlineDelete(
        PROJECT,
        NODE,
        { revision: 1 },
        { idempotencyKey: KEY, traceId: TRACE },
        () => undefined
      )
    ).resolves.toEqual({ deleted: true, outline_id: NODE, revision: 2 });
    const write = calls[1];
    expect(write?.input).toBe(`/api/v1/outlines/${NODE}/delete`);
    expect(write?.init).toMatchObject({ method: "POST", credentials: "include", body: '{"revision":1}' });
    const headers = new Headers(write?.init?.headers);
    expect(headers.get("X-CSRF-Token")).toBe("csrf-test");
    expect(headers.get("X-Trace-Id")).toBe(TRACE);
    expect(headers.get("Idempotency-Key")).toBe(KEY);
  });

  it.each(["tenant_id", "user_id", "parent_id", "cascade"])("伪造字段 %s 零请求", async (field) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const forged = { revision: 1, [field]: "伪造" } as unknown as OutlineDeleteRequest;
    await expect(
      submitOutlineDelete(PROJECT, NODE, forged, { idempotencyKey: KEY, traceId: TRACE }, () => undefined)
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["节点", { deleted: true, outline_id: OTHER, revision: 2 }],
    ["修订", { deleted: true, outline_id: NODE, revision: 1 }]
  ])("不接受错误的响应%s", async (_label, data) => {
    const responses = [envelope({ csrf_token: "csrf-test" }), envelope(data)];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(responses.shift()))
    );
    await expect(
      submitOutlineDelete(
        PROJECT,
        NODE,
        { revision: 1 },
        { idempotencyKey: KEY, traceId: TRACE },
        () => undefined
      )
    ).rejects.toBeInstanceOf(OutlineDeleteResponseError);
  });
});
