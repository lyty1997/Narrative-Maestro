import assert from "node:assert/strict";

import { test } from "vitest";

import type { AuthService } from "@narrative-maestro/core";

import { createApp } from "../../apps/api/src/app.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";

// /healthz 不碰 authService：用永不被调用的占位 service（被调到即 reject，反证 healthz 不依赖 auth/DB）。
const stubAuthService: AuthService = {
  ensureDefaultTenant: () => Promise.reject(new Error("stub: not used in healthz test")),
  startSession: () => Promise.reject(new Error("stub: not used in healthz test")),
  resolveSession: () => Promise.reject(new Error("stub: not used in healthz test")),
  endSession: () => Promise.reject(new Error("stub: not used in healthz test"))
};

const config = loadAppConfig({ NODE_ENV: "test" });

// 这条集成测试直接打 Hono app 的 fetch 入口，不启动真实端口、不连 PG。
// 它守住 API 最小运行契约：路由注册、中间件链和 JSON 响应必须能一起工作。
test("GET /healthz returns the API health contract", async () => {
  const app = createApp({ authService: stubAuthService, config });
  const response = await app.request("/healthz");
  const body: unknown = await response.json();

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.deepEqual(body, {
    ok: true,
    service: "narrative-maestro-api"
  });
});
