/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义项目 API 路由、输入校验与响应映射。
 */

/**
 * 业务路由：项目 CRUD + 项目下章节 create/list（挂 /api/v1/projects，已过 auth-boundary + CSRF + domain-error-boundary）。
 *
 * 分层：handler 只做 wire↔domain 映射 + 调 service + 按 outcome 分流，业务规则全在 core service。
 * - 写入幂等（create）：requireCommandContext 取 Idempotency-Key → service 走 UoW；outcome.replayed 决定首次 vs 重放。
 * - PATCH/DELETE：非幂等（§8.5），不取 key、不走 UoW。
 * - DomainError（not_found / *_conflict）由 domain-error-boundary 统一翻译，handler 不 try/catch。
 */
import { Hono } from "hono";

import type {
  ChapterListQuery,
  ChapterService,
  OutlineService,
  ProjectListQuery,
  ProjectService,
  RuleListQuery,
  RuleService
} from "@narrative-maestro/core";
import type {
  CreateChapterCommand,
  CreateOutlineCommand,
  CreateProjectCommand,
  CreateRuleCommand,
  PatchProjectCommand
} from "@narrative-maestro/core";
import {
  ChapterCreateRequestSchema,
  ChapterCatalogSchema,
  ChapterCatalogWithVolumesSchema,
  ChapterListFiltersSchema,
  OutlineCreateRequestSchema,
  ProjectCreateRequestSchema,
  ProjectDeleteResponseSchema,
  ProjectListFiltersSchema,
  ProjectPatchRequestSchema,
  RuleCreateWireSchema,
  RuleListFiltersSchema
} from "@narrative-maestro/shared";

import { AppError } from "../lib/app-error.ts";
import { requireCommandContext } from "../lib/idempotency.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok, okDeepJson, okList, replayResponse } from "../lib/response.ts";
import {
  includeField,
  parsePageQuery,
  parsePositiveDecimalInteger,
  requireUuidParam,
  toPageMeta
} from "../lib/route-helpers.ts";
import { chapterRecordToResource, chapterRecordToSummary } from "../lib/wire/chapter-mapper.ts";
import { projectRecordToResource, projectRecordToSummary } from "../lib/wire/project-mapper.ts";
import { outlineRecordToResource, outlineTreeToResponse } from "../lib/wire/outline-mapper.ts";
import { ruleRecordToResource } from "../lib/wire/rule-mapper.ts";
import type { AppEnv } from "../types.ts";

const PROJECTS_MAX_LIMIT = 50;
const CHAPTERS_DEFAULT_LIMIT = 50;
const CHAPTERS_MAX_LIMIT = 100;

export interface BusinessRouteDeps {
  readonly projectService: ProjectService;
  readonly chapterService: ChapterService;
  readonly ruleService: RuleService;
  readonly outlineService: OutlineService;
}

export function createProjectRoutes(deps: Readonly<BusinessRouteDeps>): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get("/:projectId/catalog", async (c) => {
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const includeVolumes = includeField(c, "include_volumes");
    const catalog = await deps.chapterService.getCatalog(c.get("tenantContext"), projectId);
    const schema = includeVolumes ? ChapterCatalogWithVolumesSchema : ChapterCatalogSchema;
    return ok(
      c,
      schema.parse({
        catalog_revision: catalog.revision,
        ...(includeVolumes && {
          volumes: catalog.volumes.map(({ id, number, title }) => ({
            volume_id: id,
            volume_number: number,
            title
          }))
        }),
        story_order_revision: catalog.storyOrderRevision,
        numbering: catalog.numbering,
        chapters: catalog.chapters.map((chapter) => ({
          chapter_id: chapter.id,
          volume_id: chapter.volumeId,
          title: chapter.title,
          display_number: chapter.displayNumber,
          effective_order: chapter.effectiveOrder,
          in_main_order: chapter.inMainOrder,
          in_story: chapter.inStory
        }))
      })
    );
  });

  // GET /api/v1/projects/{projectId}/outline：完整活动树；损坏时不返回部分成功。
  routes.get("/:projectId/outline", async (c) => {
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const tree = await deps.outlineService.getTree(c.get("tenantContext"), projectId);
    return okDeepJson(c, outlineTreeToResponse(tree));
  });

  // POST /api/v1/projects/{projectId}/outlines：创建根节点或子节点，首次与重放共享 wire 快照。
  routes.post("/:projectId/outlines", async (c) => {
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const body = await parseJsonBody(c, OutlineCreateRequestSchema);
    const command: CreateOutlineCommand = {
      projectId,
      parentId: body.parent_id,
      nodeType: body.node_type,
      title: body.title,
      body: body.body,
      metadata: body.metadata,
      ...(body.order_index === undefined ? {} : { orderIndex: body.order_index })
    };
    const opts = requireCommandContext(c, "outline.create");
    const outcome = await deps.outlineService.createOutline(
      c.get("tenantContext"),
      c.get("requestContext"),
      command,
      opts
    );
    if (outcome.replayed) return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    return ok(c, outlineRecordToResource(outcome.result), 201);
  });

  // POST /api/v1/projects：建项目（幂等 + 同事务建仓）。
  routes.post("/", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const body = await parseJsonBody(c, ProjectCreateRequestSchema);
    const command: CreateProjectCommand = {
      title: body.title,
      templateId: body.template_id,
      guidanceLevel: body.guidance_level,
      autoAdvance: body.auto_advance,
      // exactOptionalPropertyTypes：可选字段按存在与否条件展开。
      ...(body.monthly_cost_limit_microunits !== undefined
        ? { monthlyCostLimitMicrounits: body.monthly_cost_limit_microunits }
        : {})
    };
    const cmdCtx = requireCommandContext(c, "project.create");
    const outcome = await deps.projectService.createProject(ctx, requestContext, command, cmdCtx);
    if (outcome.replayed) {
      // 重放：首次快照 + status（§1.3b business-consistent replay）；成功走 data 封套、失败终态走错误封套（replayResponse 分流）。
      return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    }
    return ok(c, projectRecordToResource(outcome.result), 201);
  });

  // GET /api/v1/projects：列表（cursor 分页）。
  routes.get("/", async (c) => {
    const ctx = c.get("tenantContext");
    const { query: pageQuery, cursor } = parsePageQuery(c, { maxLimit: PROJECTS_MAX_LIMIT });
    const rawStatus = c.req.query("status");
    const filters = ProjectListFiltersSchema.safeParse({
      ...(rawStatus !== undefined ? { status: rawStatus } : {})
    });
    if (!filters.success) {
      throw new AppError("request.validation_failed", {
        params: { field: "status" },
        logMessage: `Projects 列表 status 非法：${rawStatus ?? "<undefined>"}`
      });
    }
    const query: ProjectListQuery = {
      ...pageQuery,
      ...(filters.data.status !== undefined ? { status: filters.data.status } : {})
    };
    const page = await deps.projectService.listProjects(ctx, query);
    const items = page.items.map(projectRecordToSummary);
    return okList(c, items, toPageMeta(page.nextCursor, query.limit, cursor));
  });

  // GET /api/v1/projects/{projectId}：单个项目。
  routes.get("/:projectId", async (c) => {
    const ctx = c.get("tenantContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const project = await deps.projectService.getProject(ctx, projectId);
    return ok(c, projectRecordToResource(project));
  });

  // PATCH /api/v1/projects/{projectId}：字段级更新（全部可选）。
  routes.patch("/:projectId", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const body = await parseJsonBody(c, ProjectPatchRequestSchema);
    // 空 PATCH 短路（review #15）：无任何字段时直接回当前资源，不发空 metadata_updated 事件 / 不空跑一次 UPDATE。
    if (Object.keys(body).length === 0) {
      const current = await deps.projectService.getProject(ctx, projectId);
      return ok(c, projectRecordToResource(current));
    }
    const command: PatchProjectCommand = {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.guidance_level !== undefined ? { guidanceLevel: body.guidance_level } : {}),
      ...(body.auto_advance !== undefined ? { autoAdvance: body.auto_advance } : {}),
      ...(body.monthly_cost_limit_microunits !== undefined
        ? { monthlyCostLimitMicrounits: body.monthly_cost_limit_microunits }
        : {}),
      ...(body.model_preferences !== undefined ? { modelPreferences: body.model_preferences } : {}),
      ...(body.style_config !== undefined ? { styleConfig: body.style_config } : {})
    };
    const updated = await deps.projectService.patchProject(ctx, requestContext, projectId, command);
    return ok(c, projectRecordToResource(updated));
  });

  // DELETE /api/v1/projects/{projectId}：软删（不删 Gitea / EventStore）。
  routes.delete("/:projectId", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    await deps.projectService.deleteProject(ctx, requestContext, projectId);
    return ok(c, ProjectDeleteResponseSchema.parse({ project_id: projectId, deleted: true }));
  });

  // POST /api/v1/projects/{projectId}/chapters：建章节（幂等）。
  routes.post("/:projectId/chapters", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const body = await parseJsonBody(c, ChapterCreateRequestSchema);
    const command: CreateChapterCommand = {
      projectId,
      chapterNumber: body.chapter_number,
      title: body.title,
      // volume_id / rule_id 可为 null（显式无）或缺省（不带）；null 要透传，undefined 才省略。
      ...(body.volume_id !== undefined ? { volumeId: body.volume_id } : {}),
      ...(body.rule_id !== undefined ? { ruleId: body.rule_id } : {})
    };
    const cmdCtx = requireCommandContext(c, "chapter.create");
    const outcome = await deps.chapterService.createChapter(ctx, requestContext, command, cmdCtx);
    if (outcome.replayed) {
      return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    }
    return ok(c, chapterRecordToResource(outcome.result), 201);
  });

  // GET /api/v1/projects/{projectId}/chapters：章节列表（先校验 project 属租户，§8.5）。
  routes.get("/:projectId/chapters", async (c) => {
    const ctx = c.get("tenantContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const { query: pageQuery, cursor } = parsePageQuery(c, {
      maxLimit: CHAPTERS_MAX_LIMIT,
      defaultLimit: CHAPTERS_DEFAULT_LIMIT
    });
    const rawStatus = c.req.query("status");
    const rawVolumeId = c.req.query("volume_id");
    const filters = ChapterListFiltersSchema.safeParse({
      ...(rawStatus !== undefined ? { status: rawStatus } : {}),
      ...(rawVolumeId !== undefined ? { volume_id: rawVolumeId } : {})
    });
    if (!filters.success) {
      throw new AppError("request.validation_failed", {
        params: { field: "status_or_volume_id" },
        logMessage: `Chapters 列表过滤参数非法：${filters.error.message}`
      });
    }
    const query: ChapterListQuery = {
      ...pageQuery,
      ...(filters.data.status !== undefined ? { status: filters.data.status } : {}),
      ...(filters.data.volume_id !== undefined ? { volumeId: filters.data.volume_id } : {})
    };
    const page = await deps.chapterService.listChapters(ctx, projectId, query);
    const items = page.items.map(chapterRecordToSummary);
    return okList(c, items, toPageMeta(page.nextCursor, query.limit, cursor));
  });

  // POST /api/v1/projects/{projectId}/rules：建章节规则（幂等，不触发 LLM）。
  routes.post("/:projectId/rules", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const body = await parseJsonBody(c, RuleCreateWireSchema);
    const command: CreateRuleCommand = {
      projectId,
      chapterNumber: body.chapter_number,
      detailedOutline: body.detailed_outline,
      writingConstraints: body.writing_constraints,
      hookDesign: body.hook_design,
      ...(body.volume_id !== undefined ? { volumeId: body.volume_id } : {})
    };
    const cmdCtx = requireCommandContext(c, "rule.create");
    const outcome = await deps.ruleService.createRule(ctx, requestContext, command, cmdCtx);
    if (outcome.replayed) {
      return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    }
    return ok(c, ruleRecordToResource(outcome.result), 201);
  });

  // GET /api/v1/projects/{projectId}/rules：按 chapter_number / volume_id 可选过滤的 cursor 列表。
  routes.get("/:projectId/rules", async (c) => {
    const ctx = c.get("tenantContext");
    const projectId = requireUuidParam(c, "projectId", "project.not_found", "project_id");
    const { query: pageQuery, cursor } = parsePageQuery(c);
    const rawChapterNumber = c.req.query("chapter_number");
    const rawVolumeId = c.req.query("volume_id");
    const filters = RuleListFiltersSchema.safeParse({
      ...(rawChapterNumber !== undefined
        ? { chapter_number: parsePositiveDecimalInteger(rawChapterNumber, "chapter_number") }
        : {}),
      ...(rawVolumeId !== undefined ? { volume_id: rawVolumeId } : {})
    });
    if (!filters.success) {
      throw new AppError("request.validation_failed", {
        logMessage: `Rules 列表过滤参数非法：${filters.error.message}`
      });
    }
    const query: RuleListQuery = {
      ...pageQuery,
      ...(filters.data.chapter_number !== undefined ? { chapterNumber: filters.data.chapter_number } : {}),
      ...(filters.data.volume_id !== undefined ? { volumeId: filters.data.volume_id } : {})
    };
    const page = await deps.ruleService.listRules(ctx, projectId, query);
    return okList(c, page.items.map(ruleRecordToResource), toPageMeta(page.nextCursor, query.limit, cursor));
  });

  return routes;
}
