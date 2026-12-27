/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在本机直连的 HTTP 请求上接收命令行凭据，隔离网页会话和转发入口。
 */

import { IncomingMessage } from "node:http";
import { createHash } from "node:crypto";
import { handleCliFrame } from "./cli-session.ts";
import { Hono, type Context, type Next } from "hono";
import type { CliService } from "@narrative-maestro/core";
import {
  CliPairCodeSchema,
  CliDirectorReplySchema,
  CliStatusSchema,
  CliProjectSearchSchema,
  CliContributionRequestSchema,
  CliOperationIdSchema
} from "@narrative-maestro/shared";
import {
  cliHistory,
  turnReceipt,
  grantResource,
  cliProject,
  contributionReceipt
} from "../lib/wire/cli-mapper.ts";
import { okPage, ok, okList, replayResponse } from "../lib/response.ts";
import { parsePageQuery, toPageMeta } from "../lib/route-helpers.ts";
import { cliOperationId, askDirector, strictQuery, resourceId } from "./cli-grants.ts";
import { dynamicJsonBodyLimit } from "../middleware/json-body-limit.ts";
import { parseJsonBody } from "../lib/parse.ts";

import { AppError } from "../lib/app-error.ts";
import { guardCliGrantKeys } from "../lib/idempotency.ts";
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
  "x-maestro-version",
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
    const version = c.req.header("X-Maestro-Version");
    if (c.req.path === "/api/cli/v1/session") {
      if (
        version !== "2" ||
        c.req.method !== "POST" ||
        c.req.header("Authorization") !== undefined ||
        c.req.header("Idempotency-Key") !== undefined ||
        new URL(c.req.url).search ||
        c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
      )
        throw new AppError("request.validation_failed");
    } else if (version !== undefined) throw new AppError("request.validation_failed");
    await next();
  });
  routes.use("*", guardCliGrantKeys);
  routes.post("/session", dynamicJsonBodyLimit, (c) => handleCliFrame(c, service, null));
  routes.get("/status", async (c) => {
    const pairCode = digest(c.req.header("Authorization"));
    if (new URL(c.req.url).search) throw new AppError("request.validation_failed");
    const access = await service.status(pairCode);
    return ok(
      c,
      "projectId" in access
        ? CliStatusSchema.parse({
            ...grantResource(access),
            ...(access.directorChat && {
              conversation_revision: access.conversationRevision,
              pending_turn_id: access.pendingTurnId
            })
          })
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
  routes.get("/director/history", async (c) => {
    const code = digest(c.req.header("Authorization"));
    strictQuery(c, ["cursor", "limit"]);
    const { query, cursor } = parsePageQuery(c);
    const page = await service.history.read(code, query);
    return okPage(c, cliHistory(page), toPageMeta(page.nextCursor, query.limit, cursor));
  });
  routes.get("/context", async (c) => {
    const pairCode = digest(c.req.header("Authorization"));
    if (new URL(c.req.url).search) throw new AppError("request.validation_failed");
    return ok(c, await service.context(pairCode, c.req.raw.signal));
  });
  routes.get("/receipts/:operationId", async (c) => {
    const pairCode = digest(c.req.header("Authorization"));
    if (new URL(c.req.url).search) throw new AppError("request.validation_failed");
    const operation = CliOperationIdSchema.safeParse(c.req.param("operationId"));
    if (!operation.success) throw new AppError("cli.resource_not_found");
    const record = await service.receipt(pairCode, operation.data);
    return ok(c, "operation" in record ? turnReceipt(record) : contributionReceipt(record));
  });

  const auth = (c: Context<AppEnv>) => digest(c.req.header("Authorization"));
  async function requireChat(c: Context<AppEnv>, next: Next) {
    const grant = await service.status(auth(c));
    if (!("projectId" in grant) || !grant.directorChat) throw new AppError("cli.scope_denied");
    await next();
  }
  routes.post("/director/turns", requireChat, dynamicJsonBodyLimit, (c) => askDirector(c, service, auth(c)));
  routes.post("/director/turns/:turnId/reply", requireChat, dynamicJsonBodyLimit, async (c) => {
    strictQuery(c);
    const id = cliOperationId(c, "cli.director.reply");
    const body = await parseJsonBody(c, CliDirectorReplySchema, { strictUtf8: true });
    const outcome = await service.director.reply(
      auth(c),
      id,
      {
        turnId: resourceId(c.req.param("turnId")),
        basisId: body.basis_id,
        expectedRevision: body.expected_revision,
        content: body.content,
        executor: body.executor
      },
      c.get("requestContext")
    );
    return outcome.replayed
      ? replayResponse(c, outcome.responseBody, outcome.responseStatus)
      : ok(c, turnReceipt(outcome.result), 201);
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
      const operationId = cliOperationId(c, "cli.contribution.create");
      const { basis_id, kind, text, executor } = await parseJsonBody(c, CliContributionRequestSchema, {
        strictUtf8: true
      });
      const outcome = await service.submit(
        digest(c.req.header("Authorization")),
        operationId,
        { basisId: basis_id, kind, text, ...(executor !== undefined && { executor }) },
        c.get("requestContext")
      );
      if (outcome.replayed) return replayResponse(c, outcome.responseBody, outcome.responseStatus);
      return ok(c, contributionReceipt(outcome.result), 201);
    }
  );
  return routes;
}
