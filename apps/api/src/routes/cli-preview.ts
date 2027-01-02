/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：作者在授权前只查看本次设备和入口。使用共享 Valkey 按原作者限制查询频率。
 */

import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { CliService, ValkeyClient } from "@narrative-maestro/core";
import { CliPreviewRequestSchema, CliPreviewSchema } from "@narrative-maestro/shared";
import type { AppEnv } from "../types.ts";
import { AppError, RateLimitError } from "../lib/app-error.ts";
import { ok } from "../lib/response.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { strictQuery } from "./cli-grants.ts";

// 安全边界 §5.2 的普通请求档。时钟、补充、扣减和闲置回收都在同一脚本内。
const capacity = 120;
const rate = 2;
export const consume = `
local time=redis.call('TIME')
local now=tonumber(time[1])+tonumber(time[2])/1000000
local capacity,rate=tonumber(ARGV[1]),tonumber(ARGV[2])
local prior=redis.call('HMGET',KEYS[1],'tokens','ts')
local tokens=tonumber(prior[1]) or capacity
tokens=math.min(capacity,tokens+math.max(0,now-(tonumber(prior[2]) or now))*rate)
local retry=0
if tokens>=1 then tokens=tokens-1 else retry=math.ceil((1-tokens)/rate) end
redis.call('HSET',KEYS[1],'tokens',tokens,'ts',now)
redis.call('EXPIRE',KEYS[1],math.ceil(capacity/rate)+1)
return {math.floor(tokens),retry}`;
const count = z.int().nonnegative();
async function limit(c: Context<AppEnv>, client: Pick<ValkeyClient, "eval">) {
  let result: unknown;
  try {
    result = await client.eval(
      consume,
      ["rl:cli-preview:user:" + c.get("tenantContext").userId],
      [String(capacity), String(rate)]
    );
  } catch {
    // §5.3 只允许 HTTP 频控在依赖不可用时降级，身份和申请校验必须继续执行。
    c.get("logger").warn({ event: "cli.preview_limit_unavailable" }, "配对预览频控暂不可用");
    return;
  }
  const [remaining, retry] = z.tuple([count.max(capacity), count]).parse(result);
  if (retry > 0) throw new RateLimitError(capacity, remaining, retry);
}

export function checkOrigin(c: Context<AppEnv>) {
  const origin = c.req.header("Origin");
  const site = c.req.header("Sec-Fetch-Site");
  if (!origin || (site !== undefined && site !== "same-origin")) throw new AppError("auth.csrf_invalid");
  const url = URL.parse(origin);
  // Next 开发代理改写上游 Host。只信浏览器的同源标记和本机来源，不采信转发头。
  if (
    url?.origin !== origin ||
    !["http:", "https:"].includes(url.protocol) ||
    (origin !== new URL(c.req.url).origin &&
      (site !== "same-origin" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
  )
    throw new AppError("auth.csrf_invalid");
}
export function previewRateLimit(client: Pick<ValkeyClient, "eval">): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await limit(c, client);
    await next();
  };
}
export function createPreviewRoutes(service: CliService) {
  const routes = new Hono<AppEnv>();
  routes.post("/", async (c) => {
    strictQuery(c);
    checkOrigin(c);
    if (c.req.header("Idempotency-Key") !== undefined) throw new AppError("request.invalid_idempotency_key");
    const body = await parseJsonBody(c, CliPreviewRequestSchema, { strictUtf8: true });
    const version = c.req.header("X-Maestro-Version");
    if (version !== undefined && version !== "2" && version !== "3")
      throw new AppError("request.validation_failed");
    return ok(
      c,
      CliPreviewSchema.parse(
        await service.pairing.preview(body.pair_code, version === "3" ? c.get("tenantContext") : undefined)
      )
    );
  });
  return routes;
}
