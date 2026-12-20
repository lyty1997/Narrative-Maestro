/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Director 主会话消息与显式阶段推进的 M1 HTTP 路由。
 */

import { Hono } from "hono";

import { DomainError } from "@narrative-maestro/core";
import type {
  AdvanceProjectStageCommand,
  CreateDirectorMessageCommand,
  DirectorSideService,
  DirectorService
} from "@narrative-maestro/core";
import {
  DIRECTOR_FINAL_REPLAY_HEADER,
  DIRECTOR_FINAL_REPLAY_VALUE,
  DirectorMessageCreateRequestSchema,
  DirectorSideMessageCreateRequestSchema,
  DirectorSideThreadCreateRequestSchema,
  StageAdvanceRequestSchema,
  UuidSchema
} from "@narrative-maestro/shared";

import { requireCommandContext } from "../lib/idempotency.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok, okList, replayResponse } from "../lib/response.ts";
import { parsePageQuery, requireUuidParam, toPageMeta } from "../lib/route-helpers.ts";
import {
  conversationMessageRecordToResource,
  directorSideMessageResultToResponse,
  directorSideThreadToResource,
  directorTurnResultToResponse,
  writingToResource
} from "../lib/wire/director-mapper.ts";
import { projectRecordToResource } from "../lib/wire/project-mapper.ts";
import type { AppEnv } from "../types.ts";

const DIRECTOR_MESSAGES_DEFAULT_LIMIT = 50;
const DIRECTOR_MESSAGES_MAX_LIMIT = 100;

export interface DirectorRouteDeps {
  readonly directorService: DirectorService;
  readonly directorSideService: DirectorSideService;
}

export function createDirectorRoutes(deps: Readonly<DirectorRouteDeps>): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get("/:projectId/director/writings/:writingId", async (c) => {
    const projectId = UuidSchema.safeParse(c.req.param("projectId"));
    const writingId = UuidSchema.safeParse(c.req.param("writingId"));
    if (!projectId.success || !writingId.success) throw new DomainError("director.writing_not_found");
    const writing = await deps.directorService.getWriting(
      c.get("tenantContext"),
      projectId.data,
      writingId.data
    );
    return ok(c, writingToResource(writing));
  });

  routes.put("/:projectId/director/side-threads/:sideThreadId", async (c) => {
    const ctx = c.get("tenantContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const sideThreadId = requireUuidParam(
      c,
      "sideThreadId",
      "director.side_thread_not_found",
      "side_thread_id"
    );
    const body = await parseJsonBody(c, DirectorSideThreadCreateRequestSchema);
    const thread = await deps.directorSideService.createThread(ctx, {
      projectId,
      sideThreadId,
      anchorMessageId: body.anchor_message_id
    });
    return ok(c, directorSideThreadToResource(thread));
  });

  routes.get("/:projectId/director/side-threads/:sideThreadId", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const sideThreadId = requireUuidParam(
      c,
      "sideThreadId",
      "director.side_thread_not_found",
      "side_thread_id"
    );
    const thread = await deps.directorSideService.getThread(ctx, requestContext, projectId, sideThreadId);
    return ok(c, directorSideThreadToResource(thread));
  });

  routes.post("/:projectId/director/side-threads/:sideThreadId/messages", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const sideThreadId = requireUuidParam(
      c,
      "sideThreadId",
      "director.side_thread_not_found",
      "side_thread_id"
    );
    const body = await parseJsonBody(c, DirectorSideMessageCreateRequestSchema);
    const result = await deps.directorSideService.createMessage(ctx, requestContext, {
      projectId,
      sideThreadId,
      clientMessageId: body.client_message_id,
      content: body.content,
      responseMode: body.response_mode
    });
    return ok(c, directorSideMessageResultToResponse(result));
  });

  routes.delete("/:projectId/director/side-threads/:sideThreadId", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const sideThreadId = requireUuidParam(
      c,
      "sideThreadId",
      "director.side_thread_not_found",
      "side_thread_id"
    );
    await deps.directorSideService.closeThread(ctx, requestContext, projectId, sideThreadId);
    return c.body(null, 204);
  });

  routes.get("/:projectId/director/messages", async (c) => {
    const ctx = c.get("tenantContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const { query, cursor } = parsePageQuery(c, {
      defaultLimit: DIRECTOR_MESSAGES_DEFAULT_LIMIT,
      maxLimit: DIRECTOR_MESSAGES_MAX_LIMIT
    });
    c.header("Cache-Control", "no-store");
    const includeWorkspace = c.req.query("include_workspace") === "true";
    const page = await deps.directorService.listMessages(ctx, projectId, query);
    return okList(
      c,
      page.items.map((item) => conversationMessageRecordToResource(item, includeWorkspace)),
      toPageMeta(page.nextCursor, query.limit, cursor)
    );
  });

  routes.post("/:projectId/director/messages", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const body = await parseJsonBody(c, DirectorMessageCreateRequestSchema);
    c.header("Cache-Control", "no-store");
    const w = body.workspace;
    const command: CreateDirectorMessageCommand = {
      ...(w
        ? {
            workspace: {
              kind: w.kind,
              chapterId: w.chapter_id,
              chapterRevision: w.chapter_revision,
              baseGitRef: w.base_git_ref,
              draftRevision: w.draft_revision,
              action: w.action,
              scope: w.scope,
              ...(w.selection ? { selection: w.selection } : {})
            }
          }
        : {}),
      projectId,
      clientMessageId: body.client_message_id,
      content: body.content,
      responseMode: body.response_mode
    };
    const commandContext = requireCommandContext(c, "director.message.create");
    const outcome = await deps.directorService.createMessage(ctx, requestContext, command, commandContext);
    if (outcome.replayed) {
      const validStatus =
        outcome.replayStatus === "succeeded"
          ? outcome.responseStatus >= 200 && outcome.responseStatus < 300
          : outcome.responseStatus >= 400 && outcome.responseStatus <= 599;
      if (!validStatus)
        throw new DomainError("system.unknown", { message: "Director 重放状态与 HTTP 状态不一致" });
      const response = replayResponse(c, outcome.responseBody, outcome.responseStatus);
      // 此服务的失败 replay 只来自已持久化的 failed_final，首次失败和前置拒绝不经过这里。
      if (outcome.replayStatus === "failed_final")
        response.headers.set(DIRECTOR_FINAL_REPLAY_HEADER, DIRECTOR_FINAL_REPLAY_VALUE);
      return response;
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
