/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组装 Hono API 应用、路由与中间件管线。
 */

/**
 * createApp 工厂：给定装配好的 service + config，组出 Hono app（固定 §4.1 管线顺序）。
 * 改工厂（而非模块级 app 单例）是为了注入依赖——生产用真 PG（server.ts），测试可注入真/假 service。
 */
import { Hono } from "hono";
import { CLI_GRANT_ACTIVITY_PATH } from "@narrative-maestro/shared";

import type {
  AuthService,
  ChapterService,
  CliService,
  ValkeyClient,
  DirectorService,
  DirectorSideService,
  OutlineService,
  ProjectService,
  ReviewerService,
  MaterialService,
  RuleService,
  WriterGenerationService
} from "@narrative-maestro/core";

import type { AppConfig } from "./config/env.ts";
import { authBoundary, requireAuthorSession } from "./middleware/auth-boundary.ts";
import { guardCliGrantKeys } from "./lib/idempotency.ts";
import { csrfProtection } from "./middleware/csrf.ts";
import { onError } from "./middleware/error-handler.ts";
import { dynamicJsonBodyLimit } from "./middleware/json-body-limit.ts";
import { requestContext } from "./middleware/request-context.ts";
import { browserBinding } from "./cli/web-adapter.ts";
import { authorSetupRoutes } from "./routes/author-setup.ts";
import { createAuthLifecycleRoutes, createAuthMeRoutes } from "./routes/auth.ts";
import { createChapterRoutes } from "./routes/chapters.ts";
import { devicePairingRoutes } from "./routes/device-pairing.ts";
import type { DevicePairing } from "./cli/pairing.ts";
import { createPreviewRoutes, previewRateLimit } from "./routes/cli-preview.ts";
import { createCliRoutes } from "./routes/cli.ts";
import {
  createActivityRoutes,
  createGrantRoutes,
  createCatalogGrantRoutes,
  createAuthorHistoryRoutes
} from "./routes/cli-grants.ts";
import { createDirectorRoutes } from "./routes/director.ts";
import { createProjectRoutes } from "./routes/projects.ts";
import { createOutlineRoutes } from "./routes/outlines.ts";
import { createMaterialRoutes } from "./routes/materials.ts";
import { createRuleRoutes } from "./routes/rules.ts";
import type { AppEnv } from "./types.ts";

export interface AppDeps {
  readonly devicePairing?: DevicePairing;
  readonly cliService?: CliService;
  readonly valkeyClient?: Pick<ValkeyClient, "eval">;
  readonly authService: AuthService;
  readonly projectService: ProjectService;
  readonly chapterService: ChapterService;
  readonly materialService: MaterialService;
  readonly ruleService: RuleService;
  readonly outlineService: OutlineService;
  readonly directorService: DirectorService;
  readonly directorSideService: DirectorSideService;
  readonly writerGenerationService: WriterGenerationService;
  readonly reviewerService: ReviewerService;
  readonly config: Readonly<AppConfig>;
}

export function createApp(deps: Readonly<AppDeps>): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // 管线第一道（§4.1）：request-context（request_id / trace_id / 请求级 logger）。全路由适用。
  app.use("*", requestContext);
  // body-limit 会替换原始 Request。仅在入口从进程内对象取一次归属，网络请求无法注入。
  app.use("*", async (c, next) => {
    const binding = browserBinding(c.req.raw, (token, owner) =>
      requireAuthorSession(deps.authService, token, owner)
    );
    if (binding) c.set("webBinding", binding);
    await next();
  });

  const localTools = !deps.config.isProduction && deps.config.localCliEnabled;
  const cliEnabled = localTools || !!(deps.config.selfHostedOrigin && deps.config.selfHostedPairing);
  if (cliEnabled && !deps.cliService) throw new Error("本机协作缺少授权服务");
  if (localTools && deps.cliService) app.route("/api/cli/v1", createCliRoutes(deps.cliService));

  // 授权材料不可缓存，含认证、CSRF 和输入限制提前返回的失败。
  for (const scopedPath of [
    "/api/v1/projects/:projectId/director/messages",
    ...(cliEnabled
      ? [
          CLI_GRANT_ACTIVITY_PATH,
          "/api/v1/cli-pair-previews",
          "/api/v1/cli-device-pairing",
          "/api/v1/cli-catalog-grants/*",
          "/api/v1/projects/:projectId/cli-grants/*",
          "/api/v1/projects/:projectId/cli-contributions/*"
        ]
      : [])
  ]) {
    app.use(scopedPath, async (c, next) => {
      await next();
      const { requestId, traceId } = c.get("requestContext");
      c.res.headers.set("Cache-Control", "no-store");
      c.res.headers.set("X-Request-Id", requestId);
      c.res.headers.set("X-Trace-Id", traceId);
    });
  }

  // /api/auth/*：登录 / 登出 / CSRF token——刻意不经 auth-boundary（登录前还没 session）。
  app.use("/api/auth/*", async (c, next) => {
    await next();
    // 拒绝或异常会替换原始 Response。对最终响应统一禁止缓存，包括限流和体积检查失败。
    c.res.headers.set("Cache-Control", "no-store");
  });
  app.use("/api/auth/*", guardCliGrantKeys);
  app.use("/api/auth/*", dynamicJsonBodyLimit);
  app.route("/api/auth", createAuthLifecycleRoutes(deps));

  // 在认证前登记，同时覆盖未登录、冲突和成功响应，防止同一浏览器换号后复用正文或目录。
  for (const path of [
    "/api/v1/projects/:projectId/director/writings/*",
    "/api/v1/projects/:projectId/catalog",
    "/api/v1/projects/:projectId/materials/*",
    "/api/v1/account/author-setup",
    "/api/v1/chapters/:chapterId",
    "/api/v1/chapters/:chapterId/*"
  ]) {
    app.use(path, async (c, next) => {
      await next();
      c.res.headers.set("Cache-Control", "no-store");
    });
  }

  // /api/v1/*：先 auth-boundary（验 session → 挂 TenantContext），再 CSRF（非 GET/HEAD 双提交），再业务路由。
  // 注册顺序即执行顺序：use 必须先于 route，否则中间件不覆盖后挂的路由。
  // 业务 DomainError → AppError 的翻译在全局 onError 里做（经 app.route 挂载的子 app handler 抛错直达根 onError）。
  app.use("/api/v1/*", authBoundary(deps.authService, deps.config));
  if (cliEnabled) {
    if (!deps.valkeyClient) throw new Error("本机协作缺少预览频控连接");
    app.use("/api/v1/cli-pair-previews", previewRateLimit(deps.valkeyClient));
    app.use("/api/v1/cli-device-pairing", previewRateLimit(deps.valkeyClient));
  }
  app.use("/api/v1/*", csrfProtection(deps.config));
  app.use("/api/v1/*", guardCliGrantKeys);
  app.use("/api/v1/*", dynamicJsonBodyLimit);
  // 已经写入主会话的署名属于作者的历史。关掉外部协作只停用配对、授权和外部访问。
  if (deps.cliService) app.route("/api/v1/projects", createAuthorHistoryRoutes(deps.cliService));
  if (cliEnabled && deps.cliService) {
    app.route("/api/v1/cli-pair-previews", createPreviewRoutes(deps.cliService));
    app.route("/api/v1/cli-device-pairing", devicePairingRoutes(deps));
    app.route(CLI_GRANT_ACTIVITY_PATH, createActivityRoutes());
    app.route("/api/v1/cli-catalog-grants", createCatalogGrantRoutes(deps.cliService));
    app.route("/api/v1/projects", createGrantRoutes(deps.cliService, deps.config));
  }
  if (deps.config.authorSetupAdmin && (!deps.config.isProduction || deps.config.selfHostedOrigin))
    app.route("/api/v1/account/author-setup", authorSetupRoutes(deps));
  app.route("/api/v1/auth", createAuthMeRoutes());
  app.route("/api/v1/projects", createDirectorRoutes(deps));
  app.route("/api/v1/projects", createMaterialRoutes(deps.materialService));
  app.route("/api/v1/projects", createProjectRoutes(deps));
  app.route("/api/v1/outlines", createOutlineRoutes(deps));
  app.route("/api/v1/chapters", createChapterRoutes(deps, cliEnabled));
  app.route("/api/v1/rules", createRuleRoutes(deps));

  // healthz 保持裸 { ok, service }（基础设施健康检查，不走业务 envelope、不经 auth）。
  app.get("/healthz", (c) => c.json({ ok: true, service: "narrative-maestro-api" }));

  // 全局错误兜底（管线最后一道）：AppError → ErrorResponse，未预期 → system.unknown 500（不泄露内部）。
  app.onError(onError);

  return app;
}
