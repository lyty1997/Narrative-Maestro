/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义大纲节点字段更新 API 边界。
 */

import { Hono } from "hono";

import type { DeleteOutlineCommand, OutlineService, PatchOutlineCommand } from "@narrative-maestro/core";
import { OutlineDeleteRequestSchema, OutlinePatchRequestSchema } from "@narrative-maestro/shared";

import { parseJsonBody } from "../lib/parse.ts";
import { requireCommandContext } from "../lib/idempotency.ts";
import { ok, okDeepJson, replayResponse } from "../lib/response.ts";
import { requireUuidParam } from "../lib/route-helpers.ts";
import { outlineDeleteToResponse, outlineRecordToResource } from "../lib/wire/outline-mapper.ts";
import type { AppEnv } from "../types.ts";

export function createOutlineRoutes(deps: Readonly<{ outlineService: OutlineService }>): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.patch("/:outlineId", async (c) => {
    const outlineId = requireUuidParam(c, "outlineId", "outline.not_found", "outline_id");
    const body = await parseJsonBody(c, OutlinePatchRequestSchema);
    const command: PatchOutlineCommand = {
      outlineId,
      revision: body.revision,
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(body.body === undefined ? {} : { body: body.body }),
      ...(body.metadata === undefined ? {} : { metadata: body.metadata }),
      ...(body.order_index === undefined ? {} : { orderIndex: body.order_index })
    };
    const updated = await deps.outlineService.patchOutline(
      c.get("tenantContext"),
      c.get("requestContext"),
      command
    );
    return okDeepJson(c, outlineRecordToResource(updated));
  });
  routes.post("/:outlineId/delete", async (c) => {
    const outlineId = requireUuidParam(c, "outlineId", "outline.not_found", "outline_id");
    const body = await parseJsonBody(c, OutlineDeleteRequestSchema);
    const command: DeleteOutlineCommand = { outlineId, revision: body.revision };
    const opts = requireCommandContext(c, "outline.delete");
    const outcome = await deps.outlineService.deleteOutline(
      c.get("tenantContext"),
      c.get("requestContext"),
      command,
      opts
    );
    if (outcome.replayed) return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    return ok(c, outlineDeleteToResponse(outcome.result));
  });
  return routes;
}
