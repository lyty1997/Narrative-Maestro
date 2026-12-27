/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：限定写作机登录作者在原会话开启、查询和取消设备配对。
 */

import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import type { AppEnv } from "../types.ts";
import type { AppDeps } from "../app.ts";
import { ok } from "../lib/response.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { AppError } from "../lib/app-error.ts";
import { checkOrigin } from "./cli-preview.ts";
import { strictQuery } from "./cli-grants.ts";

export function devicePairingRoutes(deps: AppDeps) {
  const routes = new Hono<AppEnv>();
  const manager = deps.devicePairing;
  const cookie = deps.config.session.cookieName;
  const owner = (token: string) => createHash("sha256").update(token).digest("hex");
  function validate(c: Context<AppEnv>) {
    strictQuery(c);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      checkOrigin(c);
      if (c.req.header("Idempotency-Key") !== undefined)
        throw new AppError("request.invalid_idempotency_key");
    }
  }
  routes.get("/", (c) => {
    validate(c);
    return ok(
      c,
      manager?.status(owner(getCookie(c, cookie) ?? "")) ?? {
        ready: false,
        hosts: [],
        phase: "idle",
        id: null,
        failed: false,
        device: null
      }
    );
  });
  routes.post("/", async (c) => {
    validate(c);
    const token = getCookie(c, cookie);
    if (!token) throw new AppError("auth.session_expired");
    if (!manager) throw new AppError("system.dependency_unavailable");
    const { host } = await parseJsonBody(c, z.strictObject({ host: z.ipv4() }), { strictUtf8: true });
    const { userId, tenantId } = c.get("tenantContext");
    const valid = async () => {
      const session = await deps.authService.resolveSession(token);
      return session?.user.id === userId && session.tenant.id === tenantId;
    };
    return ok(c, await manager.start(owner(token), host, valid, { tenantId, userId }));
  });
  routes.delete("/", async (c) => {
    validate(c);
    const { id } = await parseJsonBody(c, z.strictObject({ id: z.uuid() }), { strictUtf8: true });
    if (!manager) throw new AppError("system.dependency_unavailable");
    manager.cancel(owner(getCookie(c, cookie) ?? ""), id);
    return ok(c, { cancelled: true });
  });
  return routes;
}
