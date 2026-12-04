/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证自动审核事件、操作身份及报告快照的严格版本合同。
 */

import { describe, expect, it } from "vitest";

import {
  ReviewAutoFailedV1Schema,
  ReviewAutoRequestedV1Schema,
  ReviewerTaskStartedV3Schema,
  ReviewOperationContextV2Schema,
  ReviewReportCreatedV3Schema
} from "@narrative-maestro/core";

const REQUEST = "018f0000-0000-7000-8000-000000000a01";
const CHAPTER = "018f0000-0000-7000-8000-000000000a02";
const RULE = "018f0000-0000-7000-8000-000000000a03";
const TASK = "018f0000-0000-7000-8000-000000000a04";
const REPORT = "018f0000-0000-7000-8000-000000000a05";
const OTHER = "018f0000-0000-7000-8000-000000000a06";
const basis = {
  v: 1,
  rule_id: RULE,
  rule_revision: 2,
  detailed_outline: "细纲",
  writing_constraints: {},
  hook_design: {},
  author_intent_ids: []
};
const request = {
  chapter_id: CHAPTER,
  chapter_revision: 3,
  git_ref: "abcdef123",
  round: "textual",
  source: "writer_generated",
  requested_by_user_id: OTHER,
  review_basis: basis
};

describe("自动审核事件合同", () => {
  it("request 严格冻结 Rule 快照并拒绝正文、未知字段与错误版本", () => {
    expect(ReviewAutoRequestedV1Schema.safeParse(request).success).toBe(true);
    expect(ReviewAutoRequestedV1Schema.safeParse({ ...request, content: "正文" }).success).toBe(false);
    expect(
      ReviewAutoRequestedV1Schema.safeParse({ ...request, review_basis: { ...basis, v: 2 } }).success
    ).toBe(false);
  });

  it("任务 v3 保存 request/Rule 身份与去重的最近章节，不重复正文或基线内容", () => {
    const started = {
      task_id: TASK,
      agent_type: "reviewer",
      task_kind: "chapter_review",
      source_snapshot: {
        auto_review_request_id: REQUEST,
        chapter_id: CHAPTER,
        chapter_revision: 3,
        git_ref: "abcdef123",
        rule_id: RULE,
        rule_revision: 2,
        author_intent_ids: [],
        recent_chapters: [{ chapter_id: OTHER, git_ref: "abcdef123" }]
      }
    };
    expect(ReviewerTaskStartedV3Schema.safeParse(started).success).toBe(true);
    expect(ReviewerTaskStartedV3Schema.safeParse({ ...started, review_basis: basis }).success).toBe(false);
    expect(
      ReviewerTaskStartedV3Schema.safeParse({
        ...started,
        source_snapshot: {
          ...started.source_snapshot,
          recent_chapters: [{ chapter_id: CHAPTER, git_ref: "abcdef123" }]
        }
      }).success
    ).toBe(false);
  });

  it("操作上下文及成功/失败事件必须有完整 request 身份", () => {
    expect(
      ReviewOperationContextV2Schema.safeParse({
        v: 2,
        auto_review_request_id: REQUEST,
        task_id: TASK,
        report_id: REPORT,
        chapter_id: CHAPTER
      }).success
    ).toBe(true);
    const report = {
      auto_review_request_id: REQUEST,
      task_id: TASK,
      report_id: REPORT,
      chapter_id: CHAPTER,
      reviewed_chapter_revision: 3,
      reviewed_git_ref: "abcdef123",
      reviewed_rule_id: RULE,
      reviewed_rule_revision: 2,
      reviewed_author_intent_ids: [],
      round: "textual",
      textual_issue_count: 1,
      structural_issue_count: 0,
      blocking_issue_count: 0,
      conclusion: "pass"
    };
    expect(ReviewReportCreatedV3Schema.safeParse(report).success).toBe(true);
    expect(ReviewReportCreatedV3Schema.safeParse({ ...report, blocking_issue_count: 2 }).success).toBe(false);
    expect(ReviewReportCreatedV3Schema.safeParse({ ...report, reviewed_rule_id: undefined }).success).toBe(
      false
    );
    expect(
      ReviewAutoFailedV1Schema.safeParse({
        auto_review_request_id: REQUEST,
        task_id: TASK,
        chapter_id: CHAPTER,
        error_code: "system.unknown",
        params: {}
      }).success
    ).toBe(true);
    expect(
      ReviewAutoFailedV1Schema.safeParse({
        auto_review_request_id: REQUEST,
        task_id: TASK,
        chapter_id: CHAPTER,
        error_code: "system.unknown",
        params: {},
        prompt: "secret"
      }).success
    ).toBe(false);
  });
});
