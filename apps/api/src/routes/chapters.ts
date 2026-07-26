/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义章节 API 路由、输入校验与响应映射。
 */

/**
 * 业务路由：单章节读取 + publish / revert + 版本读（挂 /api/v1/chapters，已过 auth-boundary + CSRF + domain-error-boundary）。
 *
 * 章节 create/list 是项目下子资源（在 routes/projects.ts）；本路由承载顶层 by-id 读取、publish（P3）、版本读 versions/diff（P4）、revert（P5）。
 *
 * 分层同 projects 路由：handler 只做 wire↔domain 映射 + 调 service + 按 outcome 分流；
 * publish / revert 是幂等写——requireCommandContext 取 Idempotency-Key（scope=chapter.publish / chapter.revert），service 走 UoW；
 * DomainError（not_found / *_conflict / gitea.unavailable / gitea.version_not_found）由全局 onError 翻译（沿用「子 app 抛错父中间件 catch 不到」修法）。
 */
import { Hono } from "hono";
import type { Context } from "hono";

import type { PublishChapterCommand, RevertChapterCommand, SaveDraftCommand } from "@narrative-maestro/core";
import {
  ChapterDetailQuerySchema,
  ChapterPublishRequestSchema,
  ChapterRevertRequestSchema,
  DraftPatchRequestSchema
} from "@narrative-maestro/shared";

import { AppError } from "../lib/app-error.ts";
import { requireCommandContext } from "../lib/idempotency.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok, okList, replayResponse } from "../lib/response.ts";
import { parsePageQuery, requireUuidParam, toPageMeta } from "../lib/route-helpers.ts";
import {
  chapterPublishResultToVersionResource,
  chapterRecordToResource,
  chapterVersionContentToResource,
  chapterVersionDiffToResource,
  chapterVersionListItemToResource,
  draftSaveResultToResource
} from "../lib/wire/chapter-mapper.ts";
import type { BusinessRouteDeps } from "./projects.ts";
import type { AppEnv } from "../types.ts";

// 版本列表每页上限（契约 m1-api-contract §7.5：默认 20、最大 50），覆盖 parsePageQuery 缺省的 100。
const VERSIONS_MAX_LIMIT = 50;

// 版本 sha / diff base·head 的轻量校验（git ref：7-64 位字母数字，对齐 shared GitRefSchema 长度口径）。
// 格式不合法 → request.validation_failed(400)，避免把空串 / 垃圾透传给 Gitea 拿到错位的 503。
const GIT_REF_RE = /^[A-Za-z0-9]{7,64}$/;
function requireGitRef(c: Context<AppEnv>, value: string | undefined, field: string): string {
  if (value === undefined || !GIT_REF_RE.test(value)) {
    throw new AppError("request.validation_failed", {
      params: { field },
      logMessage: `版本 ref 参数 ${field} 非法 git ref：${value ?? "<undefined>"}`
    });
  }
  return value;
}

export function createChapterRoutes(deps: Readonly<BusinessRouteDeps>): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  // GET /api/v1/chapters/{chapterId}：单个章节（不存在 / 软删 / 跨租户 → chapter.not_found）。
  routes.get("/:chapterId", async (c) => {
    const ctx = c.get("tenantContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const rawIncludeContent = c.req.query("include_content");
    const parsedQuery = ChapterDetailQuerySchema.safeParse({
      ...(rawIncludeContent !== undefined ? { include_content: rawIncludeContent } : {})
    });
    if (!parsedQuery.success) {
      throw new AppError("request.validation_failed", {
        params: { field: "include_content" },
        logMessage: `include_content 非 true/false：${rawIncludeContent ?? "<undefined>"}`
      });
    }
    if (parsedQuery.data.include_content === "true") {
      const detail = await deps.chapterService.getChapterWithContent(ctx, chapterId);
      return ok(c, chapterRecordToResource(detail.chapter, detail.content));
    }
    const chapter = await deps.chapterService.getChapter(ctx, chapterId);
    return ok(c, chapterRecordToResource(chapter));
  });

  // PATCH /api/v1/chapters/{chapterId}/draft：保存作者编辑中的 L2 草稿（draft_revision 乐观锁，不推进主 revision）。
  // 非幂等写（无 Idempotency-Key）；CSRF 由 boundary 中间件覆盖非安全方法、body-limit 走 draft 档（json-body-limit）。
  // 不扫内容安全（L2 高频草稿，违禁内容由 L3 publish/revert 兜底，content-safety.md）。成功统一 200 DraftPatchResponse。
  // 状态门禁（仅 USER_REVIEW/APPROVED）+ 草稿锁冲突翻译在 service 层；DomainError 由全局 onError 映射。
  routes.patch("/:chapterId/draft", async (c) => {
    const ctx = c.get("tenantContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const body = await parseJsonBody(c, DraftPatchRequestSchema);
    // client_updated_at 已由 schema 校验存在，但 M1 服务端不消费（draft_revision 才是并发权威锁）——不入 command。
    const command: SaveDraftCommand = {
      chapterId,
      draftContentTemp: body.draft_content_temp,
      expectedDraftRevision: body.draft_revision,
      draftSessionId: body.draft_session_id
    };
    const result = await deps.chapterService.saveDraft(ctx, command);
    return ok(c, draftSaveResultToResource(result));
  });

  // POST /api/v1/chapters/{chapterId}/publish：把 L2 草稿提交为正式版本（幂等 + 跨存储 Gitea commit）。
  // 正文不在请求体——服务端从 draft_content_temp 读（D4）。成功统一 201 ChapterVersionResource。
  routes.post("/:chapterId/publish", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const body = await parseJsonBody(c, ChapterPublishRequestSchema);
    const command: PublishChapterCommand = {
      chapterId,
      chapterRevision: body.chapter_revision,
      draftRevision: body.draft_revision,
      baseGitRef: body.base_git_ref,
      commitMessage: body.commit_message,
      submitForReview: body.submit_for_review
    };
    const cmdCtx = requireCommandContext(c, "chapter.publish");
    const outcome = await deps.chapterService.publish(ctx, requestContext, command, cmdCtx);
    if (outcome.replayed) {
      // 重放：用首次持久化快照 + status；成功(2xx)走 data 封套、失败终态(409/503)走错误封套（replayResponse 分流）。
      return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    }
    return ok(c, chapterPublishResultToVersionResource(outcome.result), 201);
  });

  // POST /api/v1/chapters/{chapterId}/revert：把 target_sha 历史版本正文作为新前向 commit 重提（非 git reset，A.11-P5）。
  // 幂等写（scope=chapter.revert）+ CSRF；正文不在请求体（服务端按 target_sha 从 Gitea 取）。成功统一 201 ChapterVersionResource。
  // 结果与 publish 同形（ChapterVersionResource），复用 chapterPublishResultToVersionResource 映射。
  routes.post("/:chapterId/revert", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const body = await parseJsonBody(c, ChapterRevertRequestSchema);
    const command: RevertChapterCommand = {
      chapterId,
      chapterRevision: body.chapter_revision,
      targetSha: body.target_sha,
      commitMessage: body.commit_message,
      submitForReview: body.submit_for_review
    };
    const cmdCtx = requireCommandContext(c, "chapter.revert");
    const outcome = await deps.chapterService.revert(ctx, requestContext, command, cmdCtx);
    if (outcome.replayed) {
      // 重放：成功(201)走 data 封套、失败终态(409/503)走错误封套（replayResponse 分流，与 publish 一致）。
      return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    }
    return ok(c, chapterPublishResultToVersionResource(outcome.result), 201);
  });

  // GET /api/v1/chapters/{chapterId}/versions：版本列表（cursor 分页）。PG 行权威 + Gitea 拼 message（D5）。
  // 读端点不走幂等/CSRF；service 先校验章节属租户（chapter.not_found），Gitea 不可用 → gitea.unavailable。
  routes.get("/:chapterId/versions", async (c) => {
    const ctx = c.get("tenantContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    // 版本列表上限 50（契约 §7.5），覆盖 parsePageQuery 缺省的 100。
    const { query, cursor } = parsePageQuery(c, { maxLimit: VERSIONS_MAX_LIMIT });
    const page = await deps.chapterService.listVersions(ctx, chapterId, query);
    const items = page.items.map(chapterVersionListItemToResource);
    return okList(c, items, toPageMeta(page.nextCursor, query.limit, cursor));
  });

  // GET /api/v1/chapters/{chapterId}/versions/{sha}：读指定版本正文（ChapterVersionContentResource）。
  // sha 非已登记版本 / Gitea 取不到正文 → gitea.version_not_found(404)。sha 由 service findByGitRef 兜底，无需路由校验。
  routes.get("/:chapterId/versions/:sha", async (c) => {
    const ctx = c.get("tenantContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const sha = c.req.param("sha"); // 路由已匹配，必有值
    const content = await deps.chapterService.getVersion(ctx, chapterId, sha);
    return ok(c, chapterVersionContentToResource(content));
  });

  // GET /api/v1/chapters/{chapterId}/diff?base={sha}&head={sha}：两版 unified diff（TS 端算，D11）。
  // base/head 必填且须为合法 git ref（缺省/非法 → request.validation_failed 400）；任一不存在 → gitea.version_not_found。
  routes.get("/:chapterId/diff", async (c) => {
    const ctx = c.get("tenantContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const baseSha = requireGitRef(c, c.req.query("base"), "base");
    const headSha = requireGitRef(c, c.req.query("head"), "head");
    const diff = await deps.chapterService.diffVersions(ctx, chapterId, baseSha, headSha);
    return ok(c, chapterVersionDiffToResource(diff));
  });

  return routes;
}
