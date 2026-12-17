/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：处理作者关联独立安排及按稳定材料身份回读历史的请求。
 */

import { Hono, type Context } from "hono";
import type { MaterialService, PlanTarget } from "@narrative-maestro/core";
import { PlanConfirmationSchema } from "@narrative-maestro/shared";
import type { AppEnv } from "../types.ts";
import { requireCommandContext } from "../lib/idempotency.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok, okList, replayResponse } from "../lib/response.ts";
import { parsePageQuery, requireUuidParam, toPageMeta } from "../lib/route-helpers.ts";
import { planSummary, planDetail } from "../lib/wire/material-mapper.ts";

function planTarget(c: Context<AppEnv>): PlanTarget {
  return {
    projectId: requireUuidParam(c, "projectId", "project.not_found", "project_id").toLowerCase(),
    ruleId: requireUuidParam(c, "materialId", "rule.not_found", "rule_id").toLowerCase()
  };
}
export function createMaterialRoutes(service: MaterialService): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const path = "/:projectId/materials/chapter_plan/:materialId";
  routes.post(path + "/confirmations", async (c) => {
    const target = planTarget(c);
    const body = await parseJsonBody(c, PlanConfirmationSchema, { strictUtf8: true });
    const result = await service.confirmPlan(
      c.get("tenantContext"),
      c.get("requestContext"),
      {
        ...target,
        revision: body.revision,
        chapterId: body.chapter_id,
        chapterRevision: body.chapter_revision
      },
      requireCommandContext(c, "material.confirm")
    );
    return result.replayed
      ? replayResponse(c, result.responseBody, result.responseStatus)
      : ok(c, planSummary(result.result), 201);
  });
  routes.get(path + "/versions", async (c) => {
    const target = planTarget(c);
    const { query, cursor } = parsePageQuery(c);
    const page = await service.listPlans(c.get("tenantContext"), target, query);
    return okList(c, page.items.map(planSummary), toPageMeta(page.nextCursor, query.limit, cursor));
  });
  routes.get(path + "/versions/:versionId", async (c) => {
    const target = planTarget(c);
    const id = requireUuidParam(c, "versionId", "rule.not_found", "rule_id");
    return ok(c, planDetail(await service.getPlan(c.get("tenantContext"), target, id)));
  });
  return routes;
}
