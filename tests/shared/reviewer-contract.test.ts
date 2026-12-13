/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Reviewer 报告、用户审核决策、映射与状态所有权的共享契约。
 */

import { describe, expect, it } from "vitest";

import {
  ALLOWED_CHAPTER_TRANSITIONS,
  ChapterResourceSchema,
  ChapterSummarySchema,
  ChapterPublishRequestSchema,
  ChapterRevertRequestSchema,
  CONFLICT_ERROR_CODES,
  ERROR_HTTP_STATUS,
  ErrorCodeSchema,
  INTERNAL_TO_WIRE_REVIEW_CONCLUSION,
  INTERNAL_TO_WIRE_REVIEW_SEVERITY,
  OperationTypeSchema,
  ReviewDecisionCreateRequestSchema,
  ReviewDecisionSchema,
  ReviewReportSummarySchema,
  TextualReviewDimensionSchema,
  WireReviewConclusionSchema,
  WireReviewSeveritySchema,
  mapInternalReviewConclusionToWire,
  mapInternalReviewSeverityToWire
} from "@narrative-maestro/shared";

const CHAPTER_ID = "00000000-0000-7000-8000-000000000100";
const REPORT_ID = "00000000-0000-7000-8000-000000000200";
const CREATED_AT = "2026-08-24T00:00:00.000Z";

const VALID_REPORT = {
  id: REPORT_ID,
  chapter_id: CHAPTER_ID,
  reviewed_chapter_revision: 2,
  reviewed_git_ref: "9fceb02",
  round: "textual",
  conclusion: "needs_revision",
  issues: [
    {
      dimension: "character_behavior",
      severity: "major",
      summary: "角色动机与已确认设定不一致。"
    }
  ],
  created_at: CREATED_AT
} as const;

const CHAPTER_RESOURCE = {
  id: CHAPTER_ID,
  project_id: REPORT_ID,
  volume_id: "00000000-0000-7000-8000-000000000300",
  chapter_number: 1,
  title: "章节",
  status: "REVIEWING",
  draft_substate: null,
  git_ref: "9fceb02",
  revision: 2,
  draft_revision: 1,
  draft_updated_at: null,
  has_unpublished_draft: false,
  created_at: CREATED_AT,
  updated_at: CREATED_AT
} as const;

describe("Reviewer internal → wire 映射", () => {
  it("结论映射表完整且稳定", () => {
    expect(INTERNAL_TO_WIRE_REVIEW_CONCLUSION).toEqual({
      pass: "pass",
      proceed_with_issues: "pass",
      must_revise: "needs_revision",
      must_rollback: "blocked"
    });
    expect(mapInternalReviewConclusionToWire("pass")).toBe("pass");
    expect(mapInternalReviewConclusionToWire("proceed_with_issues")).toBe("pass");
    expect(mapInternalReviewConclusionToWire("must_revise")).toBe("needs_revision");
    expect(mapInternalReviewConclusionToWire("must_rollback")).toBe("blocked");
  });

  it("严重度映射表完整且不再产生 info", () => {
    expect(INTERNAL_TO_WIRE_REVIEW_SEVERITY).toEqual({
      normal: "minor",
      important: "major",
      blocking: "blocking"
    });
    expect(mapInternalReviewSeverityToWire("normal")).toBe("minor");
    expect(mapInternalReviewSeverityToWire("important")).toBe("major");
    expect(mapInternalReviewSeverityToWire("blocking")).toBe("blocking");
  });

  it("未知内部值 fail closed，不降级为 pass / minor", () => {
    expect(() => mapInternalReviewConclusionToWire("ok")).toThrow();
    expect(() => mapInternalReviewConclusionToWire(undefined)).toThrow();
    expect(() => mapInternalReviewSeverityToWire("info")).toThrow();
    expect(() => mapInternalReviewSeverityToWire(null)).toThrow();
  });
});

describe("ReviewReportSummary wire 契约", () => {
  it("冻结 textual 维度及 wire conclusion / severity 枚举", () => {
    expect(TextualReviewDimensionSchema.options).toEqual([
      "style",
      "character_behavior",
      "consistency_textual"
    ]);
    expect(WireReviewConclusionSchema.options).toEqual(["pass", "needs_revision", "blocked"]);
    expect(WireReviewSeveritySchema.options).toEqual(["minor", "major", "blocking"]);
  });

  it("接受带被审核 revision / git ref 的 textual 三维摘要", () => {
    expect(ReviewReportSummarySchema.safeParse(VALID_REPORT).success).toBe(true);
  });

  it("历史摘要可不带 Rule 基线，新摘要必须完整且意图 ID 不重复", () => {
    const basis = {
      reviewed_rule_id: REPORT_ID,
      reviewed_rule_revision: 2,
      reviewed_author_intent_ids: [CHAPTER_ID]
    };
    expect(ReviewReportSummarySchema.safeParse({ ...VALID_REPORT, ...basis }).success).toBe(true);
    expect(
      ReviewReportSummarySchema.safeParse({ ...VALID_REPORT, reviewed_rule_id: REPORT_ID }).success
    ).toBe(false);
    expect(
      ReviewReportSummarySchema.safeParse({
        ...VALID_REPORT,
        ...basis,
        reviewed_author_intent_ids: [CHAPTER_ID, CHAPTER_ID.toUpperCase()]
      }).success
    ).toBe(false);
  });

  it.each([
    { name: "缺少被审核 revision", value: { ...VALID_REPORT, reviewed_chapter_revision: undefined } },
    { name: "被审核 revision 非正整数", value: { ...VALID_REPORT, reviewed_chapter_revision: 0 } },
    { name: "被审核 git ref 过短", value: { ...VALID_REPORT, reviewed_git_ref: "abc" } },
    {
      name: "混入 structural pacing 维度",
      value: { ...VALID_REPORT, issues: [{ ...VALID_REPORT.issues[0], dimension: "pacing" }] }
    },
    {
      name: "沿用旧 wire info 严重度",
      value: { ...VALID_REPORT, issues: [{ ...VALID_REPORT.issues[0], severity: "info" }] }
    },
    { name: "把 internal conclusion 直接泄漏到 wire", value: { ...VALID_REPORT, conclusion: "must_revise" } }
  ])("拒绝 $name", ({ value }) => {
    expect(ReviewReportSummarySchema.safeParse(value).success).toBe(false);
  });
});

describe("显式用户审核决策契约", () => {
  it("只暴露三个用户终态且允许省略 reason", () => {
    expect(ReviewDecisionSchema.options).toEqual(["APPROVED", "REVISING", "BLOCKED"]);
    expect(
      ReviewDecisionCreateRequestSchema.safeParse({
        chapter_revision: 3,
        review_report_id: REPORT_ID,
        decision: "APPROVED"
      }).success
    ).toBe(true);
  });

  it.each(["APPROVED", "REVISING", "BLOCKED"] as const)("接受 %s 决策并 trim reason", (decision) => {
    const parsed = ReviewDecisionCreateRequestSchema.parse({
      chapter_revision: 3,
      review_report_id: REPORT_ID,
      decision,
      reason: "  用户已核对本轮报告。  "
    });
    expect(parsed.reason).toBe("用户已核对本轮报告。");
  });

  it.each([
    { name: "空白 reason", patch: { reason: "   " } },
    { name: "超长 reason", patch: { reason: "a".repeat(2_001) } },
    { name: "含 NUL 的 reason", patch: { reason: "坏\u0000理由" } },
    { name: "未知 decision", patch: { decision: "PASS" } },
    { name: "非法 report id", patch: { review_report_id: "report-1" } },
    { name: "非正 revision", patch: { chapter_revision: 0 } },
    { name: "客户端自报 git_ref", patch: { git_ref: "9fceb02" } }
  ])("拒绝 $name", ({ patch }) => {
    expect(
      ReviewDecisionCreateRequestSchema.safeParse({
        chapter_revision: 3,
        review_report_id: REPORT_ID,
        decision: "APPROVED",
        ...patch
      }).success
    ).toBe(false);
  });
});

describe("审核状态所有权、幂等 scope 与错误 ABI", () => {
  it.each([
    [
      ChapterPublishRequestSchema,
      { chapter_revision: 2, draft_revision: 2, base_git_ref: null, commit_message: "发布" }
    ],
    [ChapterRevertRequestSchema, { chapter_revision: 2, target_sha: "9fceb02", commit_message: "回退" }]
  ] as const)("发布与回退仅在提交审核时接受完整 Rule 身份", (schema, base) => {
    expect(schema.safeParse({ ...base, submit_for_review: false }).success).toBe(true);
    expect(schema.safeParse({ ...base, submit_for_review: true }).success).toBe(false);
    expect(schema.safeParse({ ...base, submit_for_review: true, review_rule_id: REPORT_ID }).success).toBe(
      false
    );
    expect(
      schema.safeParse({
        ...base,
        submit_for_review: true,
        review_rule_id: REPORT_ID,
        review_rule_revision: 2
      }).success
    ).toBe(true);
    expect(
      schema.safeParse({
        ...base,
        submit_for_review: false,
        review_rule_id: REPORT_ID,
        review_rule_revision: 2
      }).success
    ).toBe(false);
  });

  it.each([
    ["BACKLOG", "streaming", false],
    ["BACKLOG", "done", false],
    ["REVISING", "done", false],
    ["REVISING", null, true],
    ["DRAFTING", null, false],
    ["DRAFTING", "paused", true],
    ["DRAFTING", "done", true],
    ["DRAFTING", "streaming", true],
    ["USER_REVIEW", "paused", false],
    ["USER_REVIEW", "done", true],
    ["APPROVED", "done", true],
    ["BLOCKED", "done", true]
  ] as const)("章节与摘要对 %s / %s 的判断一致", (status, draft_substate, valid) => {
    const chapter = { ...CHAPTER_RESOURCE, status, draft_substate };
    expect(ChapterResourceSchema.safeParse(chapter).success).toBe(valid);
    expect(ChapterSummarySchema.safeParse(chapter).success).toBe(valid);
  });

  it.each([
    [null, true],
    ["abCD012", true],
    ["a".repeat(64), true],
    ["", false],
    ["abcdef", false],
    ["a".repeat(65), false],
    ["abcdefg", false],
    ["abcdef0 ", false]
  ] as const)("章节与摘要只接受空值或 7–64 位十六进制版本引用 %#", (git_ref, valid) => {
    const chapter = { ...CHAPTER_RESOURCE, status: "USER_REVIEW", git_ref };
    expect(ChapterResourceSchema.safeParse(chapter).success).toBe(valid);
    expect(ChapterSummarySchema.safeParse(chapter).success).toBe(valid);
  });

  it("章节详情仅 REVIEWING 可且必须携带严格自动审核摘要，列表不携带", () => {
    const autoReview = { request_id: REPORT_ID, source: "writer_generated", status: "queued" };
    expect(ChapterResourceSchema.safeParse(CHAPTER_RESOURCE).success).toBe(false);
    expect(ChapterResourceSchema.safeParse({ ...CHAPTER_RESOURCE, auto_review: autoReview }).success).toBe(
      true
    );
    expect(
      ChapterResourceSchema.safeParse({ ...CHAPTER_RESOURCE, status: "USER_REVIEW", auto_review: autoReview })
        .success
    ).toBe(false);
    expect(
      ChapterResourceSchema.safeParse({
        ...CHAPTER_RESOURCE,
        auto_review: { ...autoReview, status: "queued", task_id: CHAPTER_ID }
      }).success
    ).toBe(false);
    expect(ChapterSummarySchema.parse({ ...CHAPTER_RESOURCE, auto_review: autoReview })).not.toHaveProperty(
      "auto_review"
    );
  });

  it("正文即使为空也必须指向发布版本，元数据可以没有版本", () => {
    const chapter = { ...CHAPTER_RESOURCE, status: "USER_REVIEW", content_markdown: "" };
    expect(ChapterResourceSchema.safeParse(chapter).success).toBe(true);
    expect(ChapterResourceSchema.safeParse({ ...chapter, git_ref: null }).success).toBe(false);
  });

  it("Reviewer 成功只允许 REVIEWING → USER_REVIEW", () => {
    expect(ALLOWED_CHAPTER_TRANSITIONS.REVIEWING).toEqual(["USER_REVIEW"]);
    expect(ALLOWED_CHAPTER_TRANSITIONS.REVIEWING).not.toContain("APPROVED");
    expect(ALLOWED_CHAPTER_TRANSITIONS.REVIEWING).not.toContain("REVISING");
    expect(ALLOWED_CHAPTER_TRANSITIONS.REVIEWING).not.toContain("BLOCKED");
  });

  it("登记独立的用户决策幂等 operation type", () => {
    expect(OperationTypeSchema.safeParse("chapter.review.decision.create").success).toBe(true);
  });

  it("报告不存在 / 过期错误码及 HTTP 状态固定，且 stale 不冒充 current 冲突族", () => {
    expect(ErrorCodeSchema.safeParse("review.report_not_found").success).toBe(true);
    expect(ErrorCodeSchema.safeParse("review.report_stale").success).toBe(true);
    expect(ERROR_HTTP_STATUS["review.report_not_found"]).toBe(404);
    expect(ERROR_HTTP_STATUS["review.report_stale"]).toBe(409);
    expect(CONFLICT_ERROR_CODES).not.toContain("review.report_stale");
  });

  it("自动审核请求和基线错误使用约定状态码", () => {
    expect(ErrorCodeSchema.safeParse("review.auto_request_not_found").success).toBe(true);
    expect(ErrorCodeSchema.safeParse("review.intent_requires_review").success).toBe(true);
    expect(ERROR_HTTP_STATUS["review.auto_request_not_found"]).toBe(404);
    expect(ERROR_HTTP_STATUS["review.intent_requires_review"]).toBe(422);
  });
});
