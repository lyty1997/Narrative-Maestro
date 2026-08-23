/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Director 主会话消息与显式阶段推进的 M1 HTTP 路由。
 */

import { Hono } from "hono";

import type {
  AdvanceProjectStageCommand,
  CreateDirectorMessageCommand,
  DirectorService
} from "@narrative-maestro/core";
import { DirectorMessageCreateRequestSchema, StageAdvanceRequestSchema } from "@narrative-maestro/shared";

import { requireCommandContext } from "../lib/idempotency.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok, okList, replayResponse } from "../lib/response.ts";
import { parsePageQuery, requireUuidParam, toPageMeta } from "../lib/route-helpers.ts";
import {
  conversationMessageRecordToResource,
  directorTurnResultToResponse
} from "../lib/wire/director-mapper.ts";
import { projectRecordToResource } from "../lib/wire/project-mapper.ts";
import type { AppEnv } from "../types.ts";

const DIRECTOR_MESSAGES_DEFAULT_LIMIT = 50;
const DIRECTOR_MESSAGES_MAX_LIMIT = 100;

export interface DirectorRouteDeps {
  readonly directorService: DirectorService;
}

export function createDirectorRoutes(deps: Readonly<DirectorRouteDeps>): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get("/:projectId/director/messages", async (c) => {
    const ctx = c.get("tenantContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const { query, cursor } = parsePageQuery(c, {
      defaultLimit: DIRECTOR_MESSAGES_DEFAULT_LIMIT,
      maxLimit: DIRECTOR_MESSAGES_MAX_LIMIT
    });
    const page = await deps.directorService.listMessages(ctx, projectId, query);
    return okList(
      c,
      page.items.map(conversationMessageRecordToResource),
      toPageMeta(page.nextCursor, query.limit, cursor)
    );
  });

  routes.post("/:projectId/director/messages", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const body = await parseJsonBody(c, DirectorMessageCreateRequestSchema);
    const command: CreateDirectorMessageCommand = {
      projectId,
      clientMessageId: body.client_message_id,
      content: body.content,
      responseMode: body.response_mode
    };
    const commandContext = requireCommandContext(c, "director.message.create");
    const outcome = await deps.directorService.createMessage(ctx, requestContext, command, commandContext);
    if (outcome.replayed) {
      return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    }
    return ok(c, directorTurnResultToResponse(outcome.result));
  });

  routes.post("/:projectId/stages/advance", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const body = await parseJsonBody(c, StageAdvanceRequestSchema);
    const command: AdvanceProjectStageCommand = {
      projectId,
      fromStatus: body.from_status,
      toStatus: body.to_status,
      userDecisionId: body.user_decision_id
    };
    const commandContext = requireCommandContext(c, "project.stage.advance");
    const outcome = await deps.directorService.advanceStage(ctx, requestContext, command, commandContext);
    if (outcome.replayed) {
      return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    }
    return ok(c, projectRecordToResource(outcome.result));
  });

  return routes;
}
