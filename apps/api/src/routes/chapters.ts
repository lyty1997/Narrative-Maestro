/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义章节 API 路由、输入校验与响应映射。
 */

/**
 * 业务路由：单章节读取 + generate / review / publish / revert + 版本读（挂 /api/v1/chapters，已过 auth-boundary + CSRF + domain-error-boundary）。
 *
 * 章节 create/list 是项目下子资源（在 routes/projects.ts）；本路由承载顶层 by-id 读取、generate、review、publish（P3）、版本读 versions/diff（P4）、revert（P5）。
 *
 * 分层同 projects 路由：handler 只做 wire↔domain 映射 + 调 service + 按 outcome 分流；
 * generate / review / publish / revert 是幂等写——requireCommandContext 按 endpoint 取固定 scope，service 走 UoW；
 * DomainError（not_found / *_conflict / gitea.unavailable / gitea.version_not_found）由全局 onError 翻译（沿用「子 app 抛错父中间件 catch 不到」修法）。
 */
import { Hono } from "hono";

import type {
  MaterialService,
  GenerateChapterCommand,
  PublishChapterCommand,
  CreateChapterReviewDecisionCommand,
  DiscardDraftCommand,
  ReviewChapterCommand,
  RevertChapterCommand,
  SaveDraftCommand,
  ReviewerService,
  WriterGenerationService
} from "@narrative-maestro/core";
import {
  ChapterDetailQuerySchema,
  ChapterPlanSchema,
  ChapterGenerateRequestSchema,
  ChapterPublishWireSchema,
  ChapterRevertWireSchema,
  DraftDiscardRequestSchema,
  DraftAdoptionRequestSchema,
  DraftPatchRequestSchema,
  GitRefSchema,
  ReviewCreateRequestSchema,
  ReviewDecisionCreateRequestSchema
} from "@narrative-maestro/shared";

import { AppError } from "../lib/app-error.ts";
import { requireCommandContext } from "../lib/idempotency.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok, okList, replayResponse } from "../lib/response.ts";
import { createWriterSseChannel } from "../lib/writer-sse-channel.ts";
import { includeField, parsePageQuery, requireUuidParam, toPageMeta } from "../lib/route-helpers.ts";
import {
  chapterPublishResultToVersionResource,
  chapterDetailToResource,
  chapterWorkbenchToResource,
  chapterVersionContentToResource,
  chapterVersionDiffToResource,
  chapterVersionListItemToResource,
  adoptionToReceipt,
  draftDiscardToResponse,
  draftSaveResultToResource,
  draftToResource
} from "../lib/wire/chapter-mapper.ts";
import { WriterSseMapper, encodeWriterSseChunk } from "../lib/wire/llm-stream-mapper.ts";
import { reviewReportRecordToSummary } from "../lib/wire/reviewer-mapper.ts";
import { ruleRecordToResource } from "../lib/wire/rule-mapper.ts";
import type { BusinessRouteDeps } from "./projects.ts";
import type { AppEnv } from "../types.ts";

// 版本列表每页上限（契约 m1-api-contract §7.5：默认 20、最大 50），覆盖 parsePageQuery 缺省的 100。
const VERSIONS_MAX_LIMIT = 50;

const HTTP_QVALUE_RE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

interface ChapterRouteDeps extends BusinessRouteDeps {
  readonly materialService: MaterialService;
  readonly writerGenerationService: WriterGenerationService;
  readonly reviewerService: ReviewerService;
}

function acceptsWriterSse(accept: string | undefined): boolean {
  if (accept === undefined) return false;
  return accept.split(",").some((entry) => {
    const [mediaRange, ...parameters] = entry.split(";");
    if (mediaRange?.trim().toLowerCase() !== "text/event-stream") return false;

    let quality = 1;
    let sawQuality = false;
    for (const parameter of parameters) {
      const separator = parameter.indexOf("=");
      if (separator < 0) continue;
      const name = parameter.slice(0, separator).trim().toLowerCase();
      if (name !== "q") continue;
      if (sawQuality) return false;
      sawQuality = true;
      const value = parameter.slice(separator + 1).trim();
      if (!HTTP_QVALUE_RE.test(value)) return false;
      quality = Number(value);
    }
    return quality > 0;
  });
}

function requireGitRef(value: string | undefined, field: string): string {
  const parsed = GitRefSchema.safeParse(value);
  if (!parsed.success) {
    throw new AppError("request.validation_failed", {
      params: { field },
      logMessage: `版本 ref 参数 ${field} 非法`
    });
  }
  return parsed.data;
}

export function createChapterRoutes(deps: Readonly<ChapterRouteDeps>, cliEnabled = false): Hono<AppEnv> {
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
      return ok(c, chapterDetailToResource(detail, detail.content));
    }
    const detail = await deps.chapterService.getChapterDetail(ctx, chapterId);
    return ok(c, chapterDetailToResource(detail));
  });

  routes.get("/:chapterId/plan", async (c) => {
    const id = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const { projectId, chapterId, rule } = await deps.chapterService.getChapterPlan(
      c.get("tenantContext"),
      id
    );
    return ok(
      c,
      ChapterPlanSchema.parse({
        project_id: projectId,
        chapter_id: chapterId,
        match: rule ? (rule.confirmedChapterId ? "confirmed" : "position") : null,
        rule: rule ? ruleRecordToResource(rule) : null
      })
    );
  });

  routes.get("/:chapterId/workbench", async (c) => {
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const current = await deps.chapterService.getWorkbench(
      c.get("tenantContext"),
      chapterId,
      includeField(c, "include_adoptions"),
      includeField(c, "include_draft_eligibility")
    );
    return ok(c, chapterWorkbenchToResource(current));
  });

  routes.post("/:chapterId/draft/adoptions", async (c) => {
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id").toLowerCase();
    const body = await parseJsonBody(c, DraftAdoptionRequestSchema, { strictUtf8: true });
    if (!cliEnabled && "cli_contribution_id" in body) throw new AppError("cli.resource_not_found");
    const result = await deps.materialService.adoptDraft(
      c.get("tenantContext"),
      c.get("requestContext"),
      {
        chapterId,
        ...("writing_id" in body
          ? { writingId: body.writing_id.toLowerCase() }
          : { cliContributionId: body.cli_contribution_id.toLowerCase() }),
        expectedRevision: body.chapter_revision,
        expectedDraftRevision: body.draft_revision,
        expectedBaseGitRef: body.base_git_ref,
        draftSessionId: body.draft_session_id.toLowerCase(),
        baseSha256: body.base_sha256,
        source: body.source,
        target: body.target,
        action: body.action,
        compared: body.compared === true
      },
      requireCommandContext(c, "chapter.draft.adopt")
    );
    return result.replayed
      ? replayResponse(c, result.responseBody, result.responseStatus)
      : ok(c, adoptionToReceipt(result.result), 201);
  });

  // 专用恢复入口会返回未发布全文，禁止 HTTP 缓存跨会话重用。
  routes.get("/:chapterId/draft", async (c) => {
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const draft = await deps.chapterService.getDraft(c.get("tenantContext"), chapterId);
    return ok(c, draftToResource(draft));
  });

  // PATCH /api/v1/chapters/{chapterId}/draft：保存作者编辑中的 L2 草稿（draft_revision 乐观锁，不推进主 revision）。
  // 非幂等写（无 Idempotency-Key）；CSRF 由 boundary 中间件覆盖非安全方法、body-limit 走 draft 档（json-body-limit）。
  // 不扫内容安全（L2 高频草稿，违禁内容由 L3 publish/revert 兜底，content-safety.md）。成功统一 200 DraftPatchResponse。
  // 状态门禁（仅 USER_REVIEW/APPROVED）+ 草稿锁冲突翻译在 service 层；DomainError 由全局 onError 映射。
  routes.patch("/:chapterId/draft", async (c) => {
    const ctx = c.get("tenantContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const body = await parseJsonBody(c, DraftPatchRequestSchema);
    // 时间仅用于排障。缺少任一比较值时 schema 已拒绝，绝不代填当前值。
    const command: SaveDraftCommand = {
      chapterId,
      draftContentTemp: body.draft_content_temp,
      expectedRevision: body.chapter_revision,
      expectedBaseGitRef: body.base_git_ref,
      ...(body.adopt_current_base === true ? { adoptCurrentBase: true } : {}),
      expectedDraftRevision: body.draft_revision,
      draftSessionId: body.draft_session_id
    };
    const result = await deps.chapterService.saveDraft(ctx, command);
    return ok(c, draftSaveResultToResource(result));
  });

  routes.post("/:chapterId/draft/discard", async (c) => {
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const body = await parseJsonBody(c, DraftDiscardRequestSchema);
    const command: DiscardDraftCommand = {
      chapterId,
      expectedDraftRevision: body.draft_revision,
      ...("chapter_revision" in body
        ? { originalBase: { expectedRevision: body.chapter_revision, expectedBaseGitRef: body.base_git_ref } }
        : {})
    };
    const outcome = await deps.chapterService.discardDraft(
      c.get("tenantContext"),
      c.get("requestContext"),
      command,
      requireCommandContext(c, "chapter.draft.discard")
    );
    if (outcome.replayed) return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    return ok(c, draftDiscardToResponse(outcome.result));
  });

  // POST /api/v1/chapters/{chapterId}/generate：建连前完成全部快照/CAS 门禁，200 后才启动 provider。
  // Response body cancel 只 detach SSE channel；不得把浏览器断线传播成后台任务取消。
  routes.post("/:chapterId/generate", async (c) => {
    if (!acceptsWriterSse(c.req.header("Accept"))) {
      throw new AppError("request.accept_header_required", {
        params: { accept: "text/event-stream" },
        logMessage: "Writer generate 请求未显式接受 text/event-stream"
      });
    }

    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const body = await parseJsonBody(c, ChapterGenerateRequestSchema);
    const command: GenerateChapterCommand = {
      chapterId,
      chapterRevision: body.chapter_revision,
      ruleId: body.rule_id,
      ruleRevision: body.rule_revision,
      modelOverride: body.model_override ?? null
    };
    const commandContext = requireCommandContext(c, "chapter.generate");
    const channel = createWriterSseChannel({
      requestId: requestContext.requestId,
      traceId: requestContext.traceId
    });
    let mapper: WriterSseMapper | undefined;

    try {
      const start = await deps.writerGenerationService.startGeneration(
        ctx,
        requestContext,
        command,
        commandContext,
        {
          onEvent: (event) => {
            try {
              if (mapper === undefined) throw new Error("Writer SSE mapper 尚未绑定 task_id");
              for (const chunk of mapper.fromWriterEvent(event)) {
                channel.send(encodeWriterSseChunk(chunk));
              }
              if (event.type === "terminal") channel.close();
            } catch (error) {
              channel.close();
              throw error;
            }
          }
        }
      );

      if (start.kind === "http_replay") {
        channel.close();
        return replayResponse(c, start.responseBody, start.responseStatus);
      }

      mapper = new WriterSseMapper({
        traceId: requestContext.traceId,
        requestId: requestContext.requestId,
        taskId: start.taskId,
        clock: { now: () => new Date() }
      });

      if (start.kind === "terminal_replay") {
        for (const chunk of mapper.replayTerminal(start.terminal)) {
          channel.send(encodeWriterSseChunk(chunk));
        }
        channel.close();
        return channel.response;
      }

      // startGeneration 在章节状态已提交为 streaming 后才返回；Response 已构造，再明确放行 provider。
      start.acknowledge();
      return channel.response;
    } catch (error) {
      channel.close();
      throw error;
    }
  });

  // POST /api/v1/chapters/{chapterId}/review：同步执行 M1 textual 审核；完整报告留 PG，wire 只返回摘要。
  routes.post("/:chapterId/review", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const body = await parseJsonBody(c, ReviewCreateRequestSchema);
    const command: ReviewChapterCommand = {
      autoReviewRequestId: body.auto_review_request_id,
      chapterId,
      chapterRevision: body.chapter_revision,
      gitRef: body.git_ref,
      round: body.round
    };
    const commandContext = requireCommandContext(c, "chapter.review");
    const outcome = await deps.reviewerService.review(ctx, requestContext, command, commandContext);
    if (outcome.replayed) {
      return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    }
    return ok(c, reviewReportRecordToSummary(outcome.result));
  });

  // POST /api/v1/chapters/{chapterId}/review-decisions：用户基于当前最新报告独立授权章节终态。
  routes.post("/:chapterId/review-decisions", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const body = await parseJsonBody(c, ReviewDecisionCreateRequestSchema);
    const command: CreateChapterReviewDecisionCommand = {
      chapterId,
      chapterRevision: body.chapter_revision,
      reviewReportId: body.review_report_id,
      decision: body.decision,
      ...(body.reason === undefined ? {} : { reason: body.reason })
    };
    const commandContext = requireCommandContext(c, "chapter.review.decision.create");
    const outcome = await deps.chapterService.createReviewDecision(
      ctx,
      requestContext,
      command,
      commandContext
    );
    if (outcome.replayed) {
      return replayResponse(c, outcome.responseBody, outcome.responseStatus);
    }
    return ok(c, chapterDetailToResource(outcome.result));
  });

  // POST /api/v1/chapters/{chapterId}/publish：把 L2 草稿提交为正式版本（幂等 + 跨存储 Gitea commit）。
  // 正文不在请求体——服务端从 draft_content_temp 读（D4）。成功统一 201 ChapterVersionResource。
  routes.post("/:chapterId/publish", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const body = await parseJsonBody(c, ChapterPublishWireSchema);
    const command: PublishChapterCommand = {
      chapterId,
      chapterRevision: body.chapter_revision,
      draftRevision: body.draft_revision,
      baseGitRef: body.base_git_ref,
      commitMessage: body.commit_message,
      submitForReview: body.submit_for_review,
      ...("review_rule_id" in body
        ? { reviewRuleId: body.review_rule_id, reviewRuleRevision: body.review_rule_revision }
        : {})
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
    const body = await parseJsonBody(c, ChapterRevertWireSchema);
    const command: RevertChapterCommand = {
      chapterId,
      chapterRevision: body.chapter_revision,
      targetSha: body.target_sha,
      commitMessage: body.commit_message,
      submitForReview: body.submit_for_review,
      ...("review_rule_id" in body
        ? { reviewRuleId: body.review_rule_id, reviewRuleRevision: body.review_rule_revision }
        : {})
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
  // 格式错误在路由返回 400。合法但未登记的版本或缺失的正文由 service 返回 gitea.version_not_found。
  routes.get("/:chapterId/versions/:sha", async (c) => {
    const ctx = c.get("tenantContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const sha = requireGitRef(c.req.param("sha"), "sha");
    const content = await deps.chapterService.getVersion(ctx, chapterId, sha);
    return ok(c, chapterVersionContentToResource(content));
  });

  // GET /api/v1/chapters/{chapterId}/diff?base={sha}&head={sha}：两版 unified diff（TS 端算，D11）。
  // base/head 必填且须为合法 git ref（缺省/非法 → request.validation_failed 400）；任一不存在 → gitea.version_not_found。
  routes.get("/:chapterId/diff", async (c) => {
    const ctx = c.get("tenantContext");
    const chapterId = requireUuidParam(c, "chapterId", "chapter.not_found", "chapter_id");
    const baseSha = requireGitRef(c.req.query("base"), "base");
    const headSha = requireGitRef(c.req.query("head"), "head");
    const diff = await deps.chapterService.diffVersions(ctx, chapterId, baseSha, headSha);
    return ok(c, chapterVersionDiffToResource(diff));
  });

  return routes;
}
