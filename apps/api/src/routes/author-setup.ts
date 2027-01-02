/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验写作机原站管理员资格，仅向本次成功写入的原站请求交付一次设置码。
 */

import { Hono } from "hono";
import { z } from "zod";
import { UuidSchema } from "@narrative-maestro/shared";
import type { AppDeps } from "../app.ts";
import type { AppEnv } from "../types.ts";
import { AppError, RateLimitError } from "../lib/app-error.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok } from "../lib/response.ts";
import { checkOrigin, consume } from "./cli-preview.ts";
import { strictQuery } from "./cli-grants.ts";

const input = z.strictObject({
  expected_user_id: UuidSchema,
  expected_tenant_id: UuidSchema,
  expected_version: UuidSchema.nullable()
});
export function authorSetupRoutes({
  config,
  authService,
  valkeyClient
}: Pick<AppDeps, "authService" | "config" | "valkeyClient">) {
  const routes = new Hono<AppEnv>();
  routes.on(["GET", "POST"], "/", async (c) => {
    const { userId: account, tenantId: tenant } = c.get("tenantContext");
    const unavailable = () => new AppError("auth.author_setup_unavailable");
    if (
      c.get("webBinding") ||
      (config.isProduction && !config.selfHostedOrigin) ||
      config.authorSetupAdmin !== account + ":" + tenant ||
      !authService.authorSetup ||
      !valkeyClient
    )
      throw unavailable();
    strictQuery(c);
    if (c.req.header("Idempotency-Key") !== undefined) throw new AppError("request.invalid_idempotency_key");
    if (c.req.header("Sec-Fetch-Site") !== "same-origin") throw new AppError("auth.csrf_invalid");
    const write = c.req.method === "POST";
    if (write) checkOrigin(c);
    const raw = await valkeyClient.eval(
      consume,
      ["rl:author-setup:" + (write ? "issue:" : "status:") + account],
      [write ? "5" : "120", write ? String(5 / 60) : "2"]
    );
    const [, retry] = z.tuple([z.int().nonnegative(), z.int().nonnegative()]).parse(raw);
    if (retry) throw new RateLimitError(write ? 5 : 120, 0, retry);
    if (!write) {
      const state = await authService.authorSetup({ account, tenant });
      if (!state) throw unavailable();
      return ok(c, state);
    }
    const snapshot = await parseJsonBody(c, input, { strictUtf8: true });
    if (snapshot.expected_user_id !== account || snapshot.expected_tenant_id !== tenant)
      throw new AppError("auth.author_setup_changed");
    const result = await authService.authorSetup({ account, tenant }, snapshot.expected_version);
    if (!result) throw new AppError("auth.author_setup_changed");
    c.get("logger").info(
      { event: "author.setup_issued", account, tenant, renewed: snapshot.expected_version !== null },
      "已签发首次设置码"
    );
    return ok(c, result, 201);
  });
  return routes;
}
