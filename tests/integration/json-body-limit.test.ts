/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证JSON 请求体分档限制的 API 或外部适配集成边界。
 */

/**
 * #77 JSON body 解析前字节边界：路由分档、Content-Length 快拒、未知长度/chunked 增量计数与精确边界。
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import {
  dynamicJsonBodyLimit,
  JSON_BODY_LIMIT_BYTES,
  selectJsonBodyLimitTier
} from "../../apps/api/src/middleware/json-body-limit.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { requestContext } from "../../apps/api/src/middleware/request-context.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";

function buildLimitApp(): { readonly app: Hono<AppEnv>; readonly calls: () => number } {
  const app = new Hono<AppEnv>();
  let handlerCalls = 0;
  app.use("*", requestContext);
  app.use("*", dynamicJsonBodyLimit);
  app.post("*", async (c) => {
    handlerCalls += 1;
    await c.req.text();
    return c.text("ok");
  });
  app.patch("*", async (c) => {
    handlerCalls += 1;
    await c.req.text();
    return c.text("ok");
  });
  app.onError(onError);
  return { app, calls: () => handlerCalls };
}

describe("#77 动态 JSON body limit", () => {
  it.each([
    ["POST", "/api/auth/dev-login", "compact"],
    ["POST", "/api/v1/projects", "project"],
    ["PATCH", "/api/v1/projects/id", "project"],
    ["POST", "/api/v1/projects/id/rules", "longConfig"],
    ["PATCH", "/api/v1/rules/id", "longConfig"],
    ["PATCH", "/api/v1/outlines/id", "longConfig"],
    ["POST", "/api/v1/projects/id/outlines", "longConfig"],
    ["PATCH", "/api/v1/chapters/id/draft", "draft"],
    ["POST", "/api/cli/v1/contributions", "draft"],
    ["POST", "/api/cli/v1/director/turns", "compact"],
    ["POST", "/api/v1/projects/id/cli-grants", "compact"],
    ["PATCH", "/api/cli/v1/contributions", "compact"],
    ["POST", "/api/v1/future-json-route", "compact"]
  ] as const)("%s %s → %s 档", (method, path, tier) => {
    expect(selectJsonBodyLimitTier(method, path)).toBe(tier);
  });

  it("OPTIONS 不消费请求体限制器", async () => {
    const { app, calls } = buildLimitApp();
    const response = await app.request("/api/v1/projects", {
      method: "OPTIONS",
      body: "x".repeat(JSON_BODY_LIMIT_BYTES.project + 1)
    });
    expect(response.status).toBe(404);
    expect(calls()).toBe(0);
  });

  it("未知长度/chunked：恰好 compact 上限允许，+1 byte 返回统一 413 且 handler 不执行", async () => {
    const exact = buildLimitApp();
    const exactBody = "x".repeat(JSON_BODY_LIMIT_BYTES.compact);
    const exactResponse = await exact.app.request("/api/auth/dev-login", {
      method: "POST",
      headers: { "transfer-encoding": "chunked" },
      body: exactBody
    });
    expect(exactResponse.status).toBe(200);
    expect(exact.calls()).toBe(1);

    const over = buildLimitApp();
    const overResponse = await over.app.request("/api/auth/dev-login", {
      method: "POST",
      headers: { "transfer-encoding": "chunked" },
      body: `${exactBody}x`
    });
    expect(overResponse.status).toBe(413);
    expect(await overResponse.json()).toMatchObject({
      error_code: "request.body_too_large",
      params: { max_bytes: JSON_BODY_LIMIT_BYTES.compact }
    });
    expect(over.calls()).toBe(0);
  });

  it("Content-Length 明确超限时不读取 body，立即 413 且 handler 不执行", async () => {
    const { app, calls } = buildLimitApp();
    const response = await app.request("/api/v1/projects", {
      method: "POST",
      headers: {
        "content-length": String(JSON_BODY_LIMIT_BYTES.project + 1)
      },
      body: "{}"
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error_code: "request.body_too_large",
      params: { max_bytes: JSON_BODY_LIMIT_BYTES.project }
    });
    expect(calls()).toBe(0);
  });

  it("分档真实生效：40 KiB 超 compact 但可通过 project；project +1 byte 被拒", async () => {
    const withinProject = buildLimitApp();
    const response = await withinProject.app.request("/api/v1/projects", {
      method: "POST",
      body: "x".repeat(40 * 1024)
    });
    expect(response.status).toBe(200);
    expect(withinProject.calls()).toBe(1);

    const overProject = buildLimitApp();
    const rejected = await overProject.app.request("/api/v1/projects", {
      method: "POST",
      body: "x".repeat(JSON_BODY_LIMIT_BYTES.project + 1)
    });
    expect(rejected.status).toBe(413);
    expect(overProject.calls()).toBe(0);
  });
});
