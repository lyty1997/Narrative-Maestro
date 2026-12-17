/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：处理作者关联独立安排及按稳定材料身份回读历史的请求。
 */

import { Hono, type Context } from "hono";
import type {
  MaterialService,
  PlanTarget,
  MaterialTarget,
  KeepMaterialCommand
} from "@narrative-maestro/core";
import {
  PlanConfirmationSchema,
  KeepPlanSchema,
  KeepManuscriptSchema,
  MaterialKindSchema
} from "@narrative-maestro/shared";
import type { AppEnv } from "../types.ts";
import { requireCommandContext } from "../lib/idempotency.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok, okList, okDeepJson, replayResponse } from "../lib/response.ts";
import { parsePageQuery, requireUuidParam, toPageMeta } from "../lib/route-helpers.ts";
import { planSummary, entryToResource, materialToResource } from "../lib/wire/material-mapper.ts";

function planTarget(c: Context<AppEnv>): PlanTarget {
  return {
    projectId: requireUuidParam(c, "projectId", "project.not_found", "project_id").toLowerCase(),
    ruleId: requireUuidParam(c, "materialId", "rule.not_found", "rule_id").toLowerCase()
  };
}
function historyTarget(c: Context<AppEnv>): MaterialTarget {
  const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id").toLowerCase();
  const kind = MaterialKindSchema.parse(c.req.param("kind"));
  const materialId =
    kind === "outline"
      ? requireUuidParam(c, "materialId", "outline.not_found", "outline_id")
      : kind === "manuscript"
        ? requireUuidParam(c, "materialId", "chapter.not_found", "chapter_id")
        : requireUuidParam(c, "materialId", "rule.not_found", "rule_id");
  return { projectId, kind, materialId: materialId.toLowerCase() };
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
  const versions = "/:projectId/materials/:kind{manuscript|outline|chapter_plan}/:materialId/versions";
  routes.post(versions, async (c) => {
    const target = historyTarget(c);
    let command: KeepMaterialCommand;
    if (target.kind === "manuscript") {
      const body = await parseJsonBody(c, KeepManuscriptSchema, { strictUtf8: true });
      command = {
        ...target,
        kind: target.kind,
        draftRevision: body.draft_revision,
        chapterRevision: body.chapter_revision,
        gitRef: body.git_ref,
        name: body.name ?? null
      };
    } else {
      const body = await parseJsonBody(c, KeepPlanSchema, { strictUtf8: true });
      command = { ...target, kind: target.kind, revision: body.revision, name: body.name ?? null };
    }
    const result = await service.keepVersion(
      c.get("tenantContext"),
      c.get("requestContext"),
      command,
      requireCommandContext(c, "material.version.create")
    );
    return result.replayed
      ? replayResponse(c, result.responseBody, result.responseStatus)
      : ok(c, entryToResource(result.result), 201);
  });
  routes.get(versions, async (c) => {
    const target = historyTarget(c);
    const { query, cursor } = parsePageQuery(c);
    const page = await service.listHistory(c.get("tenantContext"), target, query);
    return okList(c, page.items.map(entryToResource), toPageMeta(page.nextCursor, query.limit, cursor));
  });
  routes.get(versions + "/:versionId", async (c) => {
    const target = historyTarget(c);
    const id =
      target.kind === "outline"
        ? requireUuidParam(c, "versionId", "outline.not_found", "outline_id")
        : target.kind === "manuscript"
          ? requireUuidParam(c, "versionId", "chapter.not_found", "chapter_id")
          : requireUuidParam(c, "versionId", "rule.not_found", "rule_id");
    return okDeepJson(c, materialToResource(await service.readVersion(c.get("tenantContext"), target, id)));
  });
  return routes;
}
