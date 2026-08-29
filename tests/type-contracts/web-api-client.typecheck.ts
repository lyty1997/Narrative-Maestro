/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以编译期反例守卫 JSON/SSE endpoint 与 required/forbidden operation identity 类型边界。
 */

import { z } from "zod";

import { defineEndpoint, openSse, requestJson } from "../../apps/web/src/api/client.ts";
import { createIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";

const requestSchema = z.object({ value: z.string() }).strict();
const responseSchema = z.object({ ok: z.boolean() }).strict();
const eventSchema = z.object({ type: z.literal("done") }).strict();

const requiredJson = defineEndpoint({
  method: "POST",
  path: () => "/api/v1/example",
  requestSchema,
  body: (request) => request,
  responseSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

const forbiddenJson = defineEndpoint({
  method: "GET",
  path: () => "/api/v1/example",
  requestSchema,
  responseSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

const sse = defineEndpoint({
  method: "POST",
  path: () => "/api/v1/example-stream",
  requestSchema,
  body: (request) => request,
  eventSchema,
  policy: { csrf: "required", idempotency: "required", response: "sse" }
});

const key = createIdempotencyKey("project.create");
const reviewDecisionKey = createIdempotencyKey("chapter.review.decision.create");
void reviewDecisionKey;
void requestJson(requiredJson, {
  input: { value: "ok" },
  context: { traceId: "00000000-0000-7000-8000-000000000001", idempotencyKey: key }
});
void requestJson(forbiddenJson, {
  input: { value: "ok" },
  context: { traceId: "00000000-0000-7000-8000-000000000001" }
});
void openSse(sse, {
  input: { value: "ok" },
  context: { traceId: "00000000-0000-7000-8000-000000000001", idempotencyKey: key }
});

void requestJson(requiredJson, {
  input: { value: "missing key" },
  // @ts-expect-error required endpoint 的 wrapper 必须收 OperationIdentity。
  context: { traceId: "00000000-0000-7000-8000-000000000001" }
});

void requestJson(forbiddenJson, {
  input: { value: "unexpected key" },
  context: {
    traceId: "00000000-0000-7000-8000-000000000001",
    // @ts-expect-error forbidden endpoint 不暴露 idempotencyKey 参数。
    idempotencyKey: key
  }
});

// @ts-expect-error requestJson 只接受 response:json definition。
void requestJson(sse, {
  input: { value: "wrong transport" },
  context: { traceId: "00000000-0000-7000-8000-000000000001", idempotencyKey: key }
});

// @ts-expect-error openSse 只接受 response:sse definition。
void openSse(requiredJson, {
  input: { value: "wrong transport" },
  context: { traceId: "00000000-0000-7000-8000-000000000001", idempotencyKey: key }
});

// @ts-expect-error scope 只允许 shared ABI 派生的浏览器闭集，不接受任意 string。
createIdempotencyKey("project.update");

// @ts-expect-error chapter.review 的 key 由后端 review.auto_requested.event_id 派生。
createIdempotencyKey("chapter.review");
