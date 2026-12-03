/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义大纲节点字段更新 API 边界。
 */

import { Hono } from "hono";

import type { OutlineService, PatchOutlineCommand } from "@narrative-maestro/core";
import { OutlinePatchRequestSchema } from "@narrative-maestro/shared";

import { parseJsonBody } from "../lib/parse.ts";
import { okDeepJson } from "../lib/response.ts";
import { requireUuidParam } from "../lib/route-helpers.ts";
import { outlineRecordToResource } from "../lib/wire/outline-mapper.ts";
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
  return routes;
}
