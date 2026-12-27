/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过网页登录与写入防护管理本书的外部协作权限，登录令牌仅在此处取摘要。
 */

import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import {
  CliBoundGrantSchema,
  CliBoundCatalogGrantSchema,
  CliGrantRequestSchema,
  CliGrantActivitySchema,
  CliGrantActivityResultSchema,
  CliDirectorChatSchema,
  CliCatalogRequestSchema,
  CliRevokeRequestSchema,
  CliContributionDetailSchema,
  CliOperationIdSchema,
  UuidSchema
} from "@narrative-maestro/shared";
import type { CliService } from "@narrative-maestro/core";
import type { AppConfig } from "../config/env.ts";
import { AppError } from "../lib/app-error.ts";
import { requireCommandContext } from "../lib/idempotency.ts";
import { okPage, ok, okList, replayResponse } from "../lib/response.ts";
import { parsePageQuery, toPageMeta } from "../lib/route-helpers.ts";
import {
  webHistory,
  listedGrant,
  grantResource,
  catalogResource,
  turnReceipt,
  contributionReceipt
} from "../lib/wire/cli-mapper.ts";
import type { AppEnv } from "../types.ts";
import { parseJsonBody } from "../lib/parse.ts";

function versioned(c: Context<AppEnv>) {
  const v = c.req.header("X-Maestro-Version");
  if (v !== undefined && v !== "2") throw new AppError("request.validation_failed");
  return v === "2";
}

export function cliOperationId(
  c: Context<AppEnv>,
  operation: "cli.director.chat" | "cli.director.reply" | "cli.contribution.create"
) {
  const { idempotencyKey } = requireCommandContext(c, operation);
  const parsed = CliOperationIdSchema.safeParse(idempotencyKey.slice(operation.length + 1));
  if (!parsed.success) throw new AppError("request.invalid_idempotency_key");
  return parsed.data;
}
export async function askDirector(
  c: Context<AppEnv>,
  service: CliService,
  origin: Parameters<CliService["director"]["chat"]>[0]
) {
  strictQuery(c);
  const id = cliOperationId(c, "cli.director.chat");
  const body = await parseJsonBody(c, CliDirectorChatSchema, { strictUtf8: true });
  const outcome = await service.director.chat(
    origin,
    id,
    {
      basisId: body.basis_id,
      expectedRevision: body.expected_revision,
      clientMessageId: body.client_message_id,
      content: body.content
    },
    c.get("requestContext")
  );
  return outcome.replayed
    ? replayResponse(c, outcome.responseBody, outcome.responseStatus)
    : ok(c, turnReceipt(outcome.result), 201);
}
export function resourceId(value: string | undefined): string {
  if (!value || !UuidSchema.safeParse(value).success) throw new AppError("cli.resource_not_found");
  return value.toLowerCase();
}
export function strictQuery(c: Context<AppEnv>, allowed: readonly string[] = []): void {
  for (const [key, values] of Object.entries(c.req.queries())) {
    if (!allowed.includes(key) || values.length !== 1) throw new AppError("request.validation_failed");
  }
}

function issuingSession(c: Context<AppEnv>, config: AppConfig): string {
  const token = getCookie(c, config.session.cookieName);
  if (!token) throw new AppError("auth.session_expired");
  return createHash("sha256").update(token).digest("hex");
}

export function createActivityRoutes(service: CliService, config: AppConfig): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.post("/", async (c) => {
    strictQuery(c);
    const context = requireCommandContext(c, "cli.grant.activity");
    const body = await parseJsonBody(c, CliGrantActivitySchema, { strictUtf8: true });
    const result = await service.activity(
      c.get("tenantContext"),
      issuingSession(c, config),
      body.scope === "project"
        ? { scope: "project", projectId: body.project_id, grantId: body.grant_id }
        : { scope: "catalog", grantId: body.grant_id },
      context
    );
    return result.replayed
      ? replayResponse(c, result.responseBody, result.responseStatus)
      : ok(c, CliGrantActivityResultSchema.parse(result.result));
  });
  return routes;
}

export function createCatalogGrantRoutes(service: CliService, config: AppConfig): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.get("/", async (c) => {
    strictQuery(c, ["limit", "cursor"]);
    const { query, cursor } = parsePageQuery(c);
    const v2 = versioned(c);
    const page = await service.catalog.list(c.get("tenantContext"), query);
    return okList(
      c,
      page.items.map((g) =>
        v2
          ? CliBoundCatalogGrantSchema.parse({ ...catalogResource(g), binding: g.binding ?? null })
          : catalogResource(g)
      ),
      toPageMeta(page.nextCursor, query.limit, cursor)
    );
  });
  routes.post("/", async (c) => {
    strictQuery(c);
    const body = await parseJsonBody(c, CliCatalogRequestSchema);
    const outcome = await service.catalog.authorize(
      c.get("tenantContext"),
      issuingSession(c, config),
      {
        pairCode: body.pair_code,
        ...(body.session_id !== undefined && { pairSessionId: body.session_id }),
        projectIds: body.project_ids
      },
      requireCommandContext(c, "cli.catalog.authorize")
    );
    return outcome.replayed
      ? replayResponse(c, outcome.responseBody, outcome.responseStatus)
      : ok(c, catalogResource(outcome.result), 201);
  });
  routes.post("/:id/revoke", async (c) => {
    strictQuery(c);
    await parseJsonBody(c, CliRevokeRequestSchema);
    const outcome = await service.catalog.revoke(
      c.get("tenantContext"),
      resourceId(c.req.param("id")),
      requireCommandContext(c, "cli.catalog.revoke")
    );
    return outcome.replayed
      ? replayResponse(c, outcome.responseBody, outcome.responseStatus)
      : ok(c, catalogResource(outcome.result));
  });
  return routes;
}

export function createAuthorHistoryRoutes(service: Pick<CliService, "history">): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  // 仅显式请求来源时使用问答分页。默认 GET 继续由既有的 Director 路由按原协议响应。
  routes.get("/:projectId/director/messages", async (c, next) => {
    if (c.req.query("include_source") === undefined) return next();
    strictQuery(c, ["cursor", "limit", "include_source"]);
    if (c.req.query("include_source") !== "true") throw new AppError("request.validation_failed");
    const { query, cursor } = parsePageQuery(c);
    const page = await service.history.author(
      c.get("tenantContext"),
      resourceId(c.req.param("projectId")),
      query
    );
    return okPage(c, webHistory(page), toPageMeta(page.nextCursor, query.limit, cursor));
  });
  return routes;
}

export function createGrantRoutes(service: CliService, config: AppConfig): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.get("/:projectId/cli-contributions", async (c) => {
    strictQuery(c, ["cursor", "limit", "chapter_id", "operation_id"]);
    const projectId = resourceId(c.req.param("projectId"));
    const { query, cursor } = parsePageQuery(c);
    const chapterId = UuidSchema.toLowerCase().optional().safeParse(c.req.query("chapter_id"));
    const operationId = CliOperationIdSchema.optional().safeParse(c.req.query("operation_id"));
    if (!chapterId.success || !operationId.success) throw new AppError("request.validation_failed");
    const page = await service.contributions(c.get("tenantContext"), projectId, {
      ...query,
      ...(chapterId.data ? { chapterId: chapterId.data } : {}),
      ...(operationId.data ? { operationId: operationId.data } : {})
    });
    return okList(c, page.items.map(contributionReceipt), toPageMeta(page.nextCursor, query.limit, cursor));
  });
  routes.get("/:projectId/cli-contributions/:id", async (c) => {
    strictQuery(c);
    const detail = await service.contribution(
      c.get("tenantContext"),
      resourceId(c.req.param("projectId")),
      resourceId(c.req.param("id"))
    );
    return ok(
      c,
      CliContributionDetailSchema.parse({
        ...contributionReceipt(detail),
        question: detail.question,
        materials: detail.materials,
        text: detail.text,
        stale: detail.stale
      })
    );
  });
  routes.post("/:projectId/cli-grants", async (c) => {
    strictQuery(c);
    const projectId = resourceId(c.req.param("projectId"));
    const sessionDigest = issuingSession(c, config);
    const body = await parseJsonBody(c, CliGrantRequestSchema);
    const outcome = await service.create(
      c.get("tenantContext"),
      sessionDigest,
      {
        projectId,
        pairCode: body.pair_code,
        ...(body.session_id !== undefined && { pairSessionId: body.session_id }),
        ...(body.expected_grant_id !== undefined && { expectedGrantId: body.expected_grant_id }),
        question: body.question,
        materials: body.materials,
        allow: body.allow,
        ...(body.director_chat && { directorChat: true }),
        ...(body.history_message_ids?.length && { historyMessageIds: [...body.history_message_ids].sort() }),
        chapterId: body.chapter_id ?? null
      },
      requireCommandContext(c, "cli.grant.create")
    );
    if (outcome.replayed) return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    return ok(c, grantResource(outcome.result), 201);
  });
  routes.get("/:projectId/cli-grants", async (c) => {
    strictQuery(c, ["cursor", "limit"]);
    const projectId = resourceId(c.req.param("projectId"));
    const { query, cursor } = parsePageQuery(c);
    const v2 = versioned(c);
    const page = await service.list(c.get("tenantContext"), projectId, query);
    return okPage(
      c,
      page.items.map((g) =>
        v2 ? CliBoundGrantSchema.parse({ ...listedGrant(g), binding: g.binding ?? null }) : listedGrant(g)
      ),
      toPageMeta(page.nextCursor, query.limit, cursor),
      v2 ? { active_grant_id: page.activeGrantId } : undefined
    );
  });
  routes.get("/:projectId/cli-grants/:grantId", async (c) => {
    strictQuery(c);
    const v2 = versioned(c);
    const g = await service.detail(
      c.get("tenantContext"),
      resourceId(c.req.param("projectId")),
      resourceId(c.req.param("grantId"))
    );
    return ok(
      c,
      v2 ? CliBoundGrantSchema.parse({ ...listedGrant(g), binding: g.binding ?? null }) : listedGrant(g)
    );
  });
  routes.post("/:projectId/cli-grants/:grantId/director/turns", (c) =>
    askDirector(c, service, {
      actor: c.get("tenantContext"),
      projectId: resourceId(c.req.param("projectId")),
      grantId: resourceId(c.req.param("grantId"))
    })
  );
  routes.post("/:projectId/cli-grants/:grantId/revoke", async (c) => {
    strictQuery(c);
    const projectId = resourceId(c.req.param("projectId"));
    const id = resourceId(c.req.param("grantId"));
    await parseJsonBody(c, CliRevokeRequestSchema);
    const outcome = await service.revoke(
      c.get("tenantContext"),
      projectId,
      id,
      requireCommandContext(c, "cli.grant.revoke")
    );
    if (outcome.replayed) return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    return ok(c, grantResource(outcome.result));
  });
  return routes;
}
