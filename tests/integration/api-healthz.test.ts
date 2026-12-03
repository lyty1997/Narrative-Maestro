/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证API 健康检查的 API 或外部适配集成边界。
 */

import assert from "node:assert/strict";

import { test } from "vitest";

import type { AuthService, ChapterService, ProjectService, RuleService } from "@narrative-maestro/core";

import { createApp } from "../../apps/api/src/app.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";

// /healthz 不碰任何 service：用永不被调用的占位（被调到即 reject，反证 healthz 不依赖 auth/业务/DB）。
const reject = (): Promise<never> => Promise.reject(new Error("stub: not used in healthz test"));
const stubAuthService: AuthService = {
  ensureDefaultTenant: reject,
  startSession: reject,
  resolveSession: reject,
  endSession: reject
};
const stubProjectService: ProjectService = {
  createProject: reject,
  listProjects: reject,
  getProject: reject,
  patchProject: reject,
  deleteProject: reject
};
const stubChapterService: ChapterService = {
  createChapter: reject,
  createReviewDecision: reject,
  saveDraft: reject,
  getChapter: reject,
  getChapterDetail: reject,
  getChapterWithContent: reject,
  listChapters: reject,
  publish: reject,
  revert: reject,
  listVersions: reject,
  getVersion: reject,
  diffVersions: reject
};
const stubRuleService: RuleService = {
  createRule: reject,
  listRules: reject,
  patchRule: reject
};

const config = loadAppConfig({ NODE_ENV: "test" });

// 这条集成测试直接打 Hono app 的 fetch 入口，不启动真实端口、不连 PG。
// 它守住 API 最小运行契约：路由注册、中间件链和 JSON 响应必须能一起工作。
test("GET /healthz returns the API health contract", async () => {
  const app = createApp({
    authService: stubAuthService,
    projectService: stubProjectService,
    chapterService: stubChapterService,
    ruleService: stubRuleService,
    outlineService: createUnexpectedOutlineService(),
    directorService: {
      listMessages: reject,
      createMessage: reject,
      advanceStage: reject,
      close: () => Promise.resolve()
    },
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService: { startGeneration: reject, close: () => Promise.resolve() },
    reviewerService: createUnexpectedReviewerService(),
    config
  });
  const response = await app.request("/healthz");
  const body: unknown = await response.json();

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.deepEqual(body, {
    ok: true,
    service: "narrative-maestro-api"
  });
});
