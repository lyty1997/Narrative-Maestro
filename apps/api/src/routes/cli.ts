/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在本机直连的 HTTP 请求上接收命令行凭据，隔离网页会话和转发入口。
 */

import { IncomingMessage } from "node:http";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import type { CliService } from "@narrative-maestro/core";
import {
  CliPairCodeSchema,
  CliProjectSearchSchema,
  CliContributionRequestSchema,
  CliOperationIdSchema
} from "@narrative-maestro/shared";
import { grantResource, cliProject, contributionReceipt } from "../lib/wire/cli-mapper.ts";
import { ok, okList, replayResponse } from "../lib/response.ts";
import { parsePageQuery, toPageMeta } from "../lib/route-helpers.ts";
import { strictQuery, resourceId } from "./cli-grants.ts";
import { dynamicJsonBodyLimit } from "../middleware/json-body-limit.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { requireCommandContext } from "../lib/idempotency.ts";

import { AppError } from "../lib/app-error.ts";
import type { AppEnv } from "../types.ts";

// 从 Node 套接字和原始请求目标核实，不能把代理提供的来源当作本机。
// 允许普通 HTTP 客户端的常用头，拒绝浏览器来源、Cookie 和各种代理附加头。
const CLI_HEADERS = new Set([
  "host",
  "connection",
  "accept",
  "accept-encoding",
  "accept-language",
  "user-agent",
  "authorization",
  "content-length",
  "content-type",
  "x-trace-id",
  "idempotency-key"
]);

export function isDirectCliRequest(env: AppEnv["Bindings"] | undefined): boolean {
  const request = env?.incoming;
  if (!(request instanceof IncomingMessage)) return false;
  const socket = request.socket;
  if (
    socket.remoteAddress !== "127.0.0.1" ||
    socket.localAddress !== "127.0.0.1" ||
    socket.localPort === undefined ||
    !request.url?.startsWith("/api/cli/v1/")
  ) {
    return false;
  }
  const headers = request.headersDistinct;
  return (
    headers["host"]?.[0] === `127.0.0.1:${socket.localPort}` &&
    Object.entries(headers).every(([name, values]) => CLI_HEADERS.has(name) && values?.length === 1)
  );
}

function digest(header: string | undefined): string {
  if (!header?.startsWith("Maestro ")) throw new AppError("cli.grant_invalid");
  const key = CliPairCodeSchema.safeParse(header.slice(8));
  if (!key.success) throw new AppError("cli.grant_invalid");
  return createHash("sha256").update(Buffer.from(key.data, "base64url")).digest("base64url");
}

export function createCliRoutes(service: CliService): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.use("*", async (c, next) => {
    await next();
    const { requestId, traceId } = c.get("requestContext");
    c.res.headers.set("Cache-Control", "no-store");
    c.res.headers.set("X-Request-Id", requestId);
    c.res.headers.set("X-Trace-Id", traceId);
  });
  routes.use("*", async (c, next) => {
    if (!isDirectCliRequest(c.env)) return c.notFound();
    await next();
  });
  routes.get("/status", async (c) => {
    const pairCode = digest(c.req.header("Authorization"));
    if (new URL(c.req.url).search) throw new AppError("request.validation_failed");
    const access = await service.status(pairCode);
    return ok(
      c,
      "projectId" in access
        ? grantResource(access)
        : { scope: "catalog", expires_at: access.expiresAt.toISOString() }
    );
  });
  routes.get("/projects", async (c) => {
    const code = digest(c.req.header("Authorization"));
    strictQuery(c, ["q", "cursor", "limit"]);
    const q = CliProjectSearchSchema.optional().safeParse(c.req.query("q"));
    if (!q.success) throw new AppError("request.validation_failed");
    const { query, cursor } = parsePageQuery(c, { maxLimit: 50 });
    const page = await service.catalog.search(code, {
      ...query,
      ...(q.data !== undefined ? { q: q.data } : {})
    });
    return okList(c, page.items.map(cliProject), toPageMeta(page.nextCursor, query.limit, cursor));
  });
  routes.get("/projects/:id", async (c) => {
    const code = digest(c.req.header("Authorization"));
    strictQuery(c);
    return ok(c, cliProject(await service.catalog.show(code, resourceId(c.req.param("id")))));
  });
  routes.get("/context", async (c) => {
    const pairCode = digest(c.req.header("Authorization"));
    if (new URL(c.req.url).search) throw new AppError("request.validation_failed");
    return ok(c, await service.context(pairCode));
  });
  routes.get("/receipts/:operationId", async (c) => {
    const pairCode = digest(c.req.header("Authorization"));
    if (new URL(c.req.url).search) throw new AppError("request.validation_failed");
    const operation = CliOperationIdSchema.safeParse(c.req.param("operationId"));
    if (!operation.success) throw new AppError("cli.resource_not_found");
    return ok(c, contributionReceipt(await service.receipt(pairCode, operation.data)));
  });
  routes.post(
    "/contributions",
    async (c, next) => {
      const grant = await service.status(digest(c.req.header("Authorization")));
      if (!("allow" in grant) || grant.allow.length === 0) throw new AppError("cli.scope_denied");
      await next();
    },
    dynamicJsonBodyLimit,
    async (c) => {
      if (new URL(c.req.url).search) throw new AppError("request.validation_failed");
      const operation = "cli.contribution.create";
      const { idempotencyKey } = requireCommandContext(c, operation);
      const operationId = CliOperationIdSchema.safeParse(idempotencyKey.slice(operation.length + 1));
      if (!operationId.success) throw new AppError("request.invalid_idempotency_key");
      const { basis_id, kind, text } = await parseJsonBody(c, CliContributionRequestSchema, {
        strictUtf8: true
      });
      const outcome = await service.submit(
        digest(c.req.header("Authorization")),
        operationId.data,
        { basisId: basis_id, kind, text },
        c.get("requestContext")
      );
      if (outcome.replayed) return replayResponse(c, outcome.responseBody, outcome.responseStatus);
      return ok(c, contributionReceipt(outcome.result), 201);
    }
  );
  return routes;
}
