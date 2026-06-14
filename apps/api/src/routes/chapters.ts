/**
 * 业务路由：单章节读取（挂 /api/v1/chapters，已过 auth-boundary + CSRF + domain-error-boundary）。
 *
 * 章节 create/list 是项目下子资源（在 routes/projects.ts）；本路由只承载顶层 by-id 读取。
 * publish / versions / diff / revert 需 Gitea commit，留完整 A.11，本切片不挂。
 */
import { Hono } from "hono";

import { ok } from "../lib/response.ts";
import { requireUuidParam } from "../lib/route-helpers.ts";
import { chapterRecordToResource } from "../lib/wire/chapter-mapper.ts";
import type { BusinessRouteDeps } from "./projects.ts";
import type { AppEnv } from "../types.ts";

export function createChapterRoutes(deps: Readonly<BusinessRouteDeps>): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  // GET /api/v1/chapters/{chapterId}：单个章节（不存在 / 软删 / 跨租户 → chapter.not_found）。
  routes.get("/:chapterId", async (c) => {
    const ctx = c.get("tenantContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found");
    const chapter = await deps.chapterService.getChapter(ctx, chapterId);
    return ok(c, chapterRecordToResource(chapter));
  });

  return routes;
}
