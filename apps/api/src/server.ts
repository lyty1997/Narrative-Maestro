/**
 * 生产/dev 启动入口：校验配置（生产硬断言失败即退出）→ 装配 container（真 PG）→ createApp → serve。
 */
import { serve } from "@hono/node-server";
import { ZodError } from "zod";

import { createApp } from "./app.ts";
import type { AppConfig } from "./config/env.ts";
import { loadAppConfig } from "./config/env.ts";
import { buildContainer } from "./container.ts";

const DEFAULT_PORT = 3002;

function readPort(): number {
  const raw = process.env["PORT"];
  if (raw === undefined) {
    return DEFAULT_PORT;
  }
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return port;
}

// 配置校验失败（含「生产启用 dev 登录」硬断言）→ 打印后退出，绝不降级继续。
function loadConfigOrExit(): AppConfig {
  try {
    return loadAppConfig(process.env);
  } catch (err) {
    const detail = err instanceof ZodError ? err.issues.map((i) => i.message).join("; ") : String(err);
    console.error(`[fatal] API 配置校验失败，拒绝启动：${detail}`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const config = loadConfigOrExit();
  const container = await buildContainer(config, process.env);
  const app = createApp({ authService: container.authService, config });
  const port = readPort();
  serve({ fetch: app.fetch, port }, (info) => {
    console.log(`API listening on http://127.0.0.1:${info.port}`);
  });
}

main().catch((err: unknown) => {
  console.error("[fatal] API 启动失败：", err);
  process.exit(1);
});
