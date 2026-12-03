/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证API 中间件执行顺序的 API 或外部适配集成边界。
 */

/**
 * A.06 请求管线契约自测（mock，不连 PG）：用 A.06 真实的 middleware / onError / response helper
 * 组一个测试 app，通过 Hono app.request() 内存打入口，验证 envelope / 错误码映射 / 脱敏 / trace_id。
 *
 * 断言风格：结构用 toMatchObject（body: unknown 安全断言）；UUID 字段用 JSON.stringify + 正则验，
 * 避开 asymmetric matcher（expect.stringMatching 返回 any）与对 unknown 的取值断言。
 */
import { DrizzleQueryError } from "drizzle-orm/errors";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import { ConflictDomainError, DomainError } from "@narrative-maestro/core";

import { AppError, ConflictError } from "../../apps/api/src/lib/app-error.ts";
import { errorLogFields } from "../../apps/api/src/lib/logger.ts";
import { ok, okList } from "../../apps/api/src/lib/response.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { requestContext } from "../../apps/api/src/middleware/request-context.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";

// createUuidV7 输出小写 hex + version=7 + variant=8/9/a/b。
const UUID_V7_SRC = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

// 验证 body 里某字段是 UUIDv7：序列化后正则匹配，绕开 unknown 取值与 matcher 的 any。
function expectUuidField(body: unknown, field: string): void {
  expect(JSON.stringify(body)).toMatch(new RegExp(`"${field}":"${UUID_V7_SRC}"`));
}

function buildTestApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", requestContext);
  app.get("/ok", (c) => ok(c, { hello: "world" }));
  app.get("/created", (c) => ok(c, { id: "x" }, 201));
  app.get("/list", (c) =>
    okList(c, [{ n: 1 }], { cursor: null, next_cursor: null, limit: 20, has_more: false })
  );
  app.get("/app-error", () => {
    throw new AppError("chapter.not_found", { params: { chapter_id: "abc" } });
  });
  app.get("/conflict", () => {
    throw new ConflictError("chapter.revision_conflict", { revision: 5 }, { params: { expected: 4 } });
  });
  app.get("/domain-conflict", () => {
    throw new ConflictDomainError(
      "chapter.revision_conflict",
      { id: "chapter-1", revision: 5 },
      { params: { expected_revision: 4, actual_revision: 5 } }
    );
  });
  app.get("/malformed-domain-conflict", () => {
    throw new DomainError("chapter.revision_conflict", {
      params: { internal_secret: "must not become an incomplete 409" }
    });
  });
  app.get("/boom", () => {
    throw new Error("internal db exploded — must not leak");
  });
  app.onError(onError);
  return app;
}

describe("A.06 请求管线", () => {
  it("后台错误与聚合错误同样隔离驱动参数，无 SQLSTATE 也不回退到原消息", () => {
    const transport = Object.assign(new Error("pipe closed"), { code: "EPIPE" });
    const query = new DrizzleQueryError("insert into fixture values ($1)", ["private-fixture"], transport);
    const error = new AggregateError([new Error("private-fixture", { cause: query })], "private-fixture");
    expect(errorLogFields(error)).toEqual({ db_operation: "INSERT" });
    expect(errorLogFields(transport)).toMatchObject({ err_message: "pipe closed" });
  });
  it("ConflictDomainError 构造即固定为幂等失败终态并强制携带 current", () => {
    const current = { revision: 5 };
    const err = new ConflictDomainError("chapter.revision_conflict", current, {
      params: { expected_revision: 4, actual_revision: 5 }
    });

    expect(err.idempotencyFinal).toBe(true);
    expect(err.current).toBe(current);
    expect(err.code).toBe("chapter.revision_conflict");
  });

  it("ok 封套：{ data, meta }，meta 注入 request_id/trace_id（UUIDv7）", async () => {
    const res = await buildTestApp().request("/ok");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: { hello: "world" } });
    expectUuidField(body, "request_id");
    expectUuidField(body, "trace_id");
  });

  it("ok 可指定 201", async () => {
    expect((await buildTestApp().request("/created")).status).toBe(201);
  });

  it("okList 封套：{ data, page, meta }", async () => {
    const res = await buildTestApp().request("/list");
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: [{ n: 1 }],
      page: { cursor: null, next_cursor: null, limit: 20, has_more: false }
    });
  });

  it("AppError → error_code + 映射 httpStatus（chapter.not_found = 404）", async () => {
    const res = await buildTestApp().request("/app-error");
    expect(res.status).toBe(404);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "chapter.not_found", params: { chapter_id: "abc" } });
    expectUuidField(body, "request_id");
    expectUuidField(body, "trace_id");
  });

  it("ConflictError → 409 + 回带 current 快照", async () => {
    const res = await buildTestApp().request("/conflict");
    expect(res.status).toBe(409);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      error_code: "chapter.revision_conflict",
      params: { expected: 4 },
      current: { revision: 5 }
    });
  });

  it("ConflictDomainError → 边界翻译为 ConflictError，保留 params/current", async () => {
    const res = await buildTestApp().request("/domain-conflict");
    expect(res.status).toBe(409);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      error_code: "chapter.revision_conflict",
      params: { expected_revision: 4, actual_revision: 5 },
      current: { id: "chapter-1", revision: 5 }
    });
  });

  it("普通 DomainError 误用 ConflictErrorCode → fail closed 为 system.unknown 500", async () => {
    const res = await buildTestApp().request("/malformed-domain-conflict");
    expect(res.status).toBe(500);
    const raw = await res.text();
    expect(raw).not.toContain("internal_secret");
    expect(raw).not.toContain("incomplete 409");
    const body: unknown = JSON.parse(raw);
    expect(body).toMatchObject({ error_code: "system.unknown", params: {} });
    expect(body).not.toHaveProperty("current");
  });

  it("未预期错误 → system.unknown 500，且不泄露内部 message/stack", async () => {
    const res = await buildTestApp().request("/boom");
    expect(res.status).toBe(500);
    const raw = await res.text();
    expect(raw).not.toContain("must not leak");
    expect(raw).not.toContain("db exploded");
    const body: unknown = JSON.parse(raw);
    expect(body).toMatchObject({ error_code: "system.unknown", params: {} });
  });

  it("trace_id：合法 X-Trace-Id 原样复用，缺失或非法时兜底生成 UUIDv7", async () => {
    const app = buildTestApp();
    const clientTrace = "00000000-0000-7000-8000-000000000123";
    const withHeader = await app.request("/ok", { headers: { "X-Trace-Id": clientTrace } });
    const b1: unknown = await withHeader.json();
    expect(b1).toMatchObject({ meta: { trace_id: clientTrace } });
    const without = await app.request("/ok");
    const b2: unknown = await without.json();
    expectUuidField(b2, "trace_id");
    const invalid = await app.request("/ok", { headers: { "X-Trace-Id": "client-trace-123" } });
    const b3: unknown = await invalid.json();
    expectUuidField(b3, "trace_id");
    expect(JSON.stringify(b3)).not.toContain("client-trace-123");
  });
});
