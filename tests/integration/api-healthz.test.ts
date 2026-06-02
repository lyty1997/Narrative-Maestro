import assert from "node:assert/strict";
import { test } from "vitest";
import { app } from "../../apps/api/src/app.ts";

// 这条集成测试直接打 Hono app 的 fetch 入口，不启动真实端口。
// 它守住 API 最小运行契约：路由注册、中间件链和 JSON 响应必须能一起工作。
test("GET /healthz returns the API health contract", async () => {
  const response = await app.request("/healthz");
  const body: unknown = await response.json();

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.deepEqual(body, {
    ok: true,
    service: "narrative-maestro-api"
  });
});
