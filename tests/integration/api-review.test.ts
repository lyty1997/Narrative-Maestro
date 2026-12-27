/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Reviewer textual HTTP 边界、wire 映射、幂等重放与 CSRF 门禁。
 */

import { describe, expect, it } from "vitest";

import type {
  AuthService,
  ChapterRecord,
  ChapterService,
  ProjectService,
  ReviewReportRecord,
  ReviewerService,
  RuleService,
  TenantRecord,
  UserRecord
} from "@narrative-maestro/core";
import { DomainError } from "@narrative-maestro/core";

import { createApp } from "../../apps/api/src/app.ts";
import {
  createUnexpectedMaterialService,
  createUnexpectedChapterService
} from "../helpers/chapter-service.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";

const IDS = {
  user: "00000000-0000-7000-8000-000000000001",
  tenant: "00000000-0000-7000-8000-000000000002",
  project: "00000000-0000-7000-8000-000000000003",
  chapter: "00000000-0000-7000-8000-000000000004",
  volume: "00000000-0000-7000-8000-00000000000b",
  report: "00000000-0000-7000-8000-000000000005",
  issue1: "00000000-0000-7000-8000-000000000006",
  issue2: "00000000-0000-7000-8000-000000000007",
  issue3: "00000000-0000-7000-8000-000000000008",
  requestKey: "00000000-0000-7000-8000-000000000009",
  trace: "00000000-0000-7000-8000-00000000000a"
} as const;

const NOW = new Date("2026-08-25T00:00:00.000Z");
const GIT_REF = "abcdef1234567890abcdef1234567890abcdef12";
const USER: UserRecord = {
  id: IDS.user,
  name: "Reviewer Test",
  email: "reviewer@test.local",
  emailVerified: null,
  image: null,
  timezone: "Asia/Shanghai",
  createdAt: NOW,
  updatedAt: NOW
};
const TENANT: TenantRecord = {
  id: IDS.tenant,
  name: "Reviewer Tenant",
  ownerUserId: IDS.user,
  plan: "free",
  createdAt: NOW
};

const REPORT: ReviewReportRecord = {
  id: IDS.report,
  tenantId: IDS.tenant,
  projectId: IDS.project,
  chapterId: IDS.chapter,
  reviewedChapterRevision: 7,
  reviewedGitRef: GIT_REF,
  reviewedRuleId: null,
  reviewedRuleRevision: null,
  reviewedAuthorIntentIds: null,
  conclusion: "must_rollback",
  overallRecommendation: "rollback_outline",
  issues: [
    {
      issue_id: IDS.issue1,
      dimension: "style",
      severity: "normal",
      layer: "textual",
      round: "textual",
      summary: "句式重复。",
      evidence_refs: [{ kind: "chapter_paragraph", chapter_id: IDS.chapter, paragraph_range: [1, 1] }],
      reasoning_summary: "连续使用相同句式。",
      suggestion: "调整句型。",
      blocks_next_chapter: false
    },
    {
      issue_id: IDS.issue2,
      dimension: "character_behavior",
      severity: "important",
      layer: "textual",
      round: "textual",
      summary: "动机不足。",
      evidence_refs: [{ kind: "chapter_paragraph", chapter_id: IDS.chapter, paragraph_range: [2, 2] }],
      reasoning_summary: "行动缺少触发条件。",
      suggestion: "补充触发事件。",
      blocks_next_chapter: false
    },
    {
      issue_id: IDS.issue3,
      dimension: "consistency_textual",
      severity: "blocking",
      layer: "textual",
      round: "textual",
      summary: "时间线矛盾。",
      evidence_refs: [{ kind: "chapter_paragraph", chapter_id: IDS.chapter, paragraph_range: [3, 3] }],
      reasoning_summary: "同一事件出现两个日期。",
      suggestion: "统一日期。",
      blocks_next_chapter: true
    }
  ],
  crossChapterSignals: [],
  deletedAt: null,
  createdAt: NOW
};

const DECIDED_CHAPTER: ChapterRecord = {
  id: IDS.chapter,
  tenantId: IDS.tenant,
  projectId: IDS.project,
  volumeId: IDS.volume,
  chapterNumber: 1,
  filePath: "chapters/v01/ch001.md",
  title: "旧宅钟声",
  status: "APPROVED",
  draftSubstate: null,
  gitRef: GIT_REF,
  currentVersionId: null,
  storyArcId: null,
  summary: null,
  draftContentTemp: null,
  draftRevision: 1,
  draftSessionId: null,
  draftUpdatedAt: null,
  draftBaseChapterRevision: null,
  draftBaseGitRef: null,
  revision: 9,
  deletedAt: null,
  createdAt: NOW,
  updatedAt: NOW
};

const reject = (): Promise<never> => Promise.reject(new Error("测试不应调用该 service"));
const authService: AuthService = {
  ensureDefaultTenant: reject,
  startSession: reject,
  resolveSession: (token) => Promise.resolve(token === "good" ? { user: USER, tenant: TENANT } : null),
  endSession: () => Promise.resolve()
};
const projectService: ProjectService = {
  createProject: reject,
  listProjects: reject,
  getProject: reject,
  patchProject: reject,
  deleteProject: reject
};
const chapterService: ChapterService = createUnexpectedChapterService();
const ruleService: RuleService = {
  createRule: reject,
  listRules: reject,
  patchRule: reject
};

function buildApp(
  reviewerService: ReviewerService,
  chapterOverrides: Readonly<Partial<ChapterService>> = {}
) {
  return createApp({
    materialService: createUnexpectedMaterialService(),
    authService,
    projectService,
    chapterService: { ...chapterService, ...chapterOverrides },
    ruleService,
    outlineService: createUnexpectedOutlineService(),
    directorService: {
      getWriting: reject,
      listMessages: reject,
      createMessage: reject,
      advanceStage: reject,
      close: () => Promise.resolve()
    },
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService: { startGeneration: reject, close: () => Promise.resolve() },
    reviewerService,
    config: loadAppConfig({ NODE_ENV: "test" })
  });
}

function headers(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    cookie: "nm.session=good; nm.csrf=review-csrf",
    "content-type": "application/json",
    "idempotency-key": `chapter.review:${IDS.requestKey}`,
    "x-csrf-token": "review-csrf",
    "x-trace-id": IDS.trace,
    ...overrides
  };
}

const VALID_BODY = JSON.stringify({
  auto_review_request_id: IDS.requestKey,
  chapter_revision: 7,
  git_ref: GIT_REF,
  round: "textual"
});

const unexpectedReviewerService: ReviewerService = {
  review: reject,
  close: () => Promise.resolve()
};

describe("POST /api/v1/chapters/:chapterId/review", () => {
  it("传递冻结命令与 chapter.review key，并穷尽映射 conclusion/severity 到 textual 摘要", async () => {
    let received: unknown;
    const app = buildApp({
      review(ctx, requestContext, command, commandContext) {
        received = { ctx, requestContext, command, commandContext };
        return Promise.resolve({ replayed: false, result: REPORT });
      },
      close: () => Promise.resolve()
    });

    const response = await app.request(`/api/v1/chapters/${IDS.chapter}/review`, {
      method: "POST",
      headers: headers(),
      body: VALID_BODY
    });

    expect(response.status).toBe(200);
    expect(received).toMatchObject({
      ctx: { tenantId: IDS.tenant, userId: IDS.user },
      requestContext: { traceId: IDS.trace },
      command: {
        autoReviewRequestId: IDS.requestKey,
        chapterId: IDS.chapter,
        chapterRevision: 7,
        gitRef: GIT_REF,
        round: "textual"
      },
      commandContext: {
        operationType: "chapter.review",
        idempotencyKey: `chapter.review:${IDS.requestKey}`
      }
    });
    expect(await response.json()).toMatchObject({
      data: {
        id: IDS.report,
        chapter_id: IDS.chapter,
        reviewed_chapter_revision: 7,
        reviewed_git_ref: GIT_REF,
        round: "textual",
        conclusion: "blocked",
        issues: [
          { dimension: "style", severity: "minor", summary: "句式重复。" },
          { dimension: "character_behavior", severity: "major", summary: "动机不足。" },
          { dimension: "consistency_textual", severity: "blocking", summary: "时间线矛盾。" }
        ],
        created_at: NOW.toISOString()
      }
    });
  });

  it("成功重放直接返回首次冻结 wire snapshot，不重新投影内部报告", async () => {
    const snapshot = {
      id: IDS.report,
      chapter_id: IDS.chapter,
      reviewed_chapter_revision: 7,
      reviewed_git_ref: GIT_REF,
      round: "textual",
      conclusion: "pass",
      issues: [],
      created_at: NOW.toISOString()
    };
    const app = buildApp({
      review: () => Promise.resolve({ replayed: true, responseStatus: 200, responseBody: snapshot }),
      close: () => Promise.resolve()
    });

    const response = await app.request(`/api/v1/chapters/${IDS.chapter}/review`, {
      method: "POST",
      headers: headers(),
      body: VALID_BODY
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: snapshot });
  });

  it.each([
    {
      body: {
        auto_review_request_id: IDS.requestKey,
        chapter_revision: 7,
        git_ref: GIT_REF,
        round: "structural"
      },
      label: "非 textual round"
    },
    {
      body: {
        auto_review_request_id: IDS.requestKey,
        chapter_revision: 7,
        git_ref: GIT_REF,
        round: "textual",
        decision: "APPROVED"
      },
      label: "未知决策字段"
    },
    { body: { chapter_revision: 7, git_ref: GIT_REF, round: "textual" }, label: "缺少 durable request" }
  ])("$label 在 service 前按严格 request schema 拒绝", async ({ body }) => {
    let calls = 0;
    const app = buildApp({
      review: () => {
        calls += 1;
        return reject();
      },
      close: () => Promise.resolve()
    });
    const response = await app.request(`/api/v1/chapters/${IDS.chapter}/review`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(body)
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(calls).toBe(0);
  });

  it.each([
    {
      label: "缺幂等键",
      headers: {},
      removeIdempotencyKey: true,
      errorCode: "request.idempotency_required"
    },
    {
      label: "错误 CSRF",
      headers: { "x-csrf-token": "wrong" },
      removeIdempotencyKey: false,
      errorCode: "auth.csrf_invalid"
    }
  ])("$label 不进入 service", async ({ headers: headerOverrides, removeIdempotencyKey, errorCode }) => {
    let calls = 0;
    const app = buildApp({
      review: () => {
        calls += 1;
        return reject();
      },
      close: () => Promise.resolve()
    });
    const requestHeaders = headers(headerOverrides);
    if (removeIdempotencyKey) delete requestHeaders["idempotency-key"];
    const response = await app.request(`/api/v1/chapters/${IDS.chapter}/review`, {
      method: "POST",
      headers: requestHeaders,
      body: VALID_BODY
    });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await response.json()).toMatchObject({ error_code: errorCode });
    expect(calls).toBe(0);
  });
});

describe("章节最新报告读取与 POST /api/v1/chapters/:chapterId/review-decisions", () => {
  function decisionHeaders(overrides: Record<string, string> = {}): Record<string, string> {
    return headers({
      "idempotency-key": `chapter.review.decision.create:${IDS.requestKey}`,
      ...overrides
    });
  }

  const validDecisionBody = JSON.stringify({
    chapter_revision: 8,
    review_report_id: IDS.report,
    decision: "APPROVED",
    reason: "  已核对报告，仍确认当前正文。  "
  });

  it("GET 章节详情返回最近审核摘要，供客户端取得当前 report identity", async () => {
    const app = buildApp(unexpectedReviewerService, {
      getChapterDetail: () =>
        Promise.resolve({
          chapter: { ...DECIDED_CHAPTER, status: "USER_REVIEW", revision: 8 },
          latestReview: REPORT
        })
    });

    const response = await app.request(`/api/v1/chapters/${IDS.chapter}`, {
      headers: { cookie: "nm.session=good" }
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        id: IDS.chapter,
        status: "USER_REVIEW",
        revision: 8,
        latest_review: { id: IDS.report, conclusion: "blocked" }
      }
    });
  });

  it("传递显式用户决策与固定幂等 scope，并返回含原报告事实的迁移后 ChapterResource", async () => {
    let received: unknown;
    const app = buildApp(unexpectedReviewerService, {
      createReviewDecision(ctx, requestContext, command, commandContext) {
        received = { ctx, requestContext, command, commandContext };
        return Promise.resolve({
          replayed: false,
          result: { chapter: DECIDED_CHAPTER, latestReview: REPORT }
        });
      }
    });

    const response = await app.request(`/api/v1/chapters/${IDS.chapter}/review-decisions`, {
      method: "POST",
      headers: decisionHeaders(),
      body: validDecisionBody
    });

    expect(response.status).toBe(200);
    expect(received).toMatchObject({
      ctx: { tenantId: IDS.tenant, userId: IDS.user },
      requestContext: { traceId: IDS.trace },
      command: {
        chapterId: IDS.chapter,
        chapterRevision: 8,
        reviewReportId: IDS.report,
        decision: "APPROVED",
        reason: "已核对报告，仍确认当前正文。"
      },
      commandContext: {
        operationType: "chapter.review.decision.create",
        idempotencyKey: `chapter.review.decision.create:${IDS.requestKey}`
      }
    });
    expect(await response.json()).toMatchObject({
      data: {
        id: IDS.chapter,
        status: "APPROVED",
        revision: 9,
        // 报告建议仍是 blocked；用户显式 APPROVED 不得回写或伪造报告结论。
        latest_review: { id: IDS.report, conclusion: "blocked" }
      }
    });
  });

  it("成功重放直接返回首次冻结 ChapterResource，不重新读取当前章节或报告", async () => {
    const snapshot = {
      id: IDS.chapter,
      project_id: IDS.project,
      volume_id: IDS.volume,
      chapter_number: 1,
      title: "首次快照",
      status: "REVISING",
      draft_substate: null,
      git_ref: GIT_REF,
      revision: 9,
      draft_revision: 1,
      draft_updated_at: null,
      has_unpublished_draft: false,
      latest_review: {
        id: IDS.report,
        chapter_id: IDS.chapter,
        reviewed_chapter_revision: 7,
        reviewed_git_ref: GIT_REF,
        round: "textual",
        conclusion: "blocked",
        issues: [],
        created_at: NOW.toISOString()
      },
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString()
    };
    const app = buildApp(unexpectedReviewerService, {
      createReviewDecision: () =>
        Promise.resolve({ replayed: true, responseStatus: 200, responseBody: snapshot })
    });

    const response = await app.request(`/api/v1/chapters/${IDS.chapter}/review-decisions`, {
      method: "POST",
      headers: decisionHeaders(),
      body: validDecisionBody
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: snapshot });
  });

  it.each([
    {
      label: "Reviewer conclusion 不是用户决策枚举",
      body: { chapter_revision: 8, review_report_id: IDS.report, decision: "pass" }
    },
    {
      label: "缺少精确报告身份",
      body: { chapter_revision: 8, decision: "APPROVED" }
    },
    {
      label: "空白 reason",
      body: { chapter_revision: 8, review_report_id: IDS.report, decision: "BLOCKED", reason: "   " }
    },
    {
      label: "未知自动推进字段",
      body: {
        chapter_revision: 8,
        review_report_id: IDS.report,
        decision: "APPROVED",
        auto_advance: true
      }
    }
  ])("$label 在 service 前被严格 schema 拒绝", async ({ body }) => {
    let calls = 0;
    const app = buildApp(unexpectedReviewerService, {
      createReviewDecision: () => {
        calls += 1;
        return reject();
      }
    });
    const response = await app.request(`/api/v1/chapters/${IDS.chapter}/review-decisions`, {
      method: "POST",
      headers: decisionHeaders(),
      body: JSON.stringify(body)
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(calls).toBe(0);
  });

  it("错误幂等 scope 在 service 前稳定拒绝", async () => {
    const response = await buildApp(unexpectedReviewerService).request(
      `/api/v1/chapters/${IDS.chapter}/review-decisions`,
      {
        method: "POST",
        headers: decisionHeaders({ "idempotency-key": `chapter.review:${IDS.requestKey}` }),
        body: validDecisionBody
      }
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error_code: "request.invalid_idempotency_key" });
  });

  it.each([
    ["review.report_not_found", 404],
    ["review.report_stale", 409],
    ["chapter.invalid_transition", 409]
  ] as const)("service 的 %s 由统一边界映射为 %s", async (errorCode, status) => {
    const app = buildApp(unexpectedReviewerService, {
      createReviewDecision: () => Promise.reject(new DomainError(errorCode))
    });
    const response = await app.request(`/api/v1/chapters/${IDS.chapter}/review-decisions`, {
      method: "POST",
      headers: decisionHeaders(),
      body: validDecisionBody
    });

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error_code: errorCode });
  });
});
