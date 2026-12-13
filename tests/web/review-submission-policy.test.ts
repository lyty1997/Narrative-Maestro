/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：覆盖发布与回退的审核基线矩阵、变形关系、陈旧选择和请求片段。
 */

import { describe, expect, it } from "vitest";

import {
  ChapterPublishRequestSchema,
  ChapterRevertRequestSchema,
  type ReviewReportSummary,
  type RuleResource
} from "@narrative-maestro/shared";
import {
  buildReviewSubmissionFields,
  deriveReviewSubmissionPolicy,
  type ReviewSubmissionInput
} from "../../apps/web/src/features/chapters/review-submission-policy.ts";

const id = (suffix: string) => "018f0000-0000-7000-8000-0000000000" + suffix;
const intents = [
  { id: id("a1"), kind: "suspense", summary: "隐去来人身份" },
  { id: id("b2"), kind: "plot_adjustment", summary: "先到客栈，再进城" }
];
const rule: RuleResource = {
  id: id("c3"),
  project_id: id("d4"),
  volume_id: id("e5"),
  chapter_number: 1,
  detailed_outline: "夜访客栈",
  writing_constraints: {},
  hook_design: { author_intents: intents },
  revision: 7
};
const legacy: ReviewReportSummary = {
  id: id("f6"),
  chapter_id: id("a7"),
  reviewed_chapter_revision: 4,
  reviewed_git_ref: "a".repeat(40),
  round: "textual",
  conclusion: "pass",
  issues: [],
  created_at: "2026-08-01T00:00:00.000Z"
};
const report: ReviewReportSummary = {
  ...legacy,
  reviewed_rule_id: rule.id,
  reviewed_rule_revision: 7,
  reviewed_author_intent_ids: intents.map((intent) => intent.id)
};

describe.each(["publish", "revert"] as const)("#206 %s 重审依据", (operation) => {
  function input(latestReport: unknown = report, currentRule: unknown = rule): ReviewSubmissionInput {
    return { operation, currentRule, latestReport };
  }

  it.each([
    ["exact", report],
    ["rule_changed", { ...report, reviewed_rule_id: id("ab") }],
    ["rule_changed", { ...report, reviewed_rule_revision: 6 }],
    ["rule_changed", { ...report, reviewed_rule_revision: 8 }],
    ["missing_report", null],
    ["legacy_report", legacy],
    ["unknown_basis", { ...legacy, reviewed_rule_id: rule.id }],
    ["unknown_basis", { ...legacy, reviewed_rule_id: rule.id, reviewed_rule_revision: 7 }],
    ["unknown_basis", { ...report, reviewed_rule_revision: null }],
    ["unknown_basis", { ...report, reviewed_author_intent_ids: [id("a1"), id("A1")] }],
    ["unknown_basis", { reviewed: true }],
    ["unknown_basis", "pending"],
    ["intents_changed", { ...report, reviewed_author_intent_ids: [id("a1")] }],
    ["intents_changed", { ...report, reviewed_author_intent_ids: [id("b2"), id("a1")] }]
  ] as const)("%s %# 审核状态及严格请求", (reason, latest) => {
    const evidence = input(latest);
    const policy = deriveReviewSubmissionPolicy(evidence);
    const exact = reason === "exact";
    expect(policy).toEqual({
      operation,
      reason,
      rule: { id: rule.id, revision: 7 },
      canConfirm: true,
      forced: !exact,
      canDisable: exact,
      defaultSubmit: !exact || operation === "revert"
    });
    const submitting = buildReviewSubmissionFields(evidence, policy, true);
    expect(submitting).toEqual({ submit_for_review: true, review_rule_id: rule.id, review_rule_revision: 7 });
    function validate(fields: unknown) {
      const common = { chapter_revision: 8, commit_message: "本章调整" };
      const request =
        operation === "publish"
          ? { ...common, draft_revision: 5, base_git_ref: null }
          : { ...common, target_sha: "b".repeat(40) };
      const schema = operation === "publish" ? ChapterPublishRequestSchema : ChapterRevertRequestSchema;
      const wire = Object.assign(request, fields);
      expect(schema.parse(wire)).toEqual(wire);
    }
    validate(submitting);
    if (exact) {
      const skip = buildReviewSubmissionFields(evidence, policy, false);
      expect(skip).toEqual({ submit_for_review: false });
      expect(Object.keys(skip)).toEqual(["submit_for_review"]);
      validate(skip);
    } else {
      const forged = deriveReviewSubmissionPolicy(input());
      expect(() => buildReviewSubmissionFields(evidence, forged, false)).toThrow();
    }
  });

  it.each([
    null,
    undefined,
    {},
    { ...rule, id: "unknown" },
    { ...rule, revision: 0 },
    { ...rule, revision: "7" },
    { ...rule, revision: 2147483648 },
    { ...rule, hook_design: { author_intents: null } }
  ])("当前 Rule 无法确认 %# 时必须重新读取", (currentRule) => {
    const evidence = { operation, currentRule, latestReport: report };
    const policy = deriveReviewSubmissionPolicy(evidence);
    expect(policy).toEqual({
      operation,
      reason: "rule_unavailable",
      rule: null,
      canConfirm: false,
      forced: true,
      defaultSubmit: true,
      canDisable: false
    });
    for (const submit of [true, false])
      expect(() => buildReviewSubmissionFields(evidence, policy, submit)).toThrow();
  });

  it("展示顺序、时间与启发式不改变判定，当前版本任意变化会使确认失效", () => {
    const policy = deriveReviewSubmissionPolicy(input());
    const presentation = {
      operation,
      latestReport: { ...report, created_at: "1999-11-11T01:01:01Z" },
      currentRule: { ...rule, updated_at: "2099-12-12T00:00:00Z" },
      displayIntents: [...intents].reverse(),
      heuristic: operation === "publish"
    };
    expect(deriveReviewSubmissionPolicy(presentation)).toEqual(policy);
    for (const currentRule of [
      { ...rule, revision: 6 },
      { ...rule, revision: 8 },
      { ...rule, id: id("bb") }
    ]) {
      const changed = { ...presentation, currentRule };
      expect(deriveReviewSubmissionPolicy(changed)).toMatchObject({
        reason: "rule_changed",
        forced: true,
        defaultSubmit: true,
        canDisable: false
      });
      for (const submit of [true, false])
        expect(() => buildReviewSubmissionFields(changed, policy, submit)).toThrow();
    }
  });

  it("空意图由持久化的 [] 证明，合法 UUID 大小写不产生伪冲突", () => {
    const noIntents = input(
      { ...report, reviewed_rule_id: rule.id.toUpperCase(), reviewed_author_intent_ids: [] },
      { ...rule, hook_design: {} }
    );
    expect(deriveReviewSubmissionPolicy(noIntents).reason).toBe("exact");
    expect(
      deriveReviewSubmissionPolicy(
        input({ ...report, reviewed_author_intent_ids: intents.map((i) => i.id.toUpperCase()) })
      ).reason
    ).toBe("exact");
  });

  it("保留确认时的规则身份，已选开启也不能携旧版本提交", () => {
    const mutable = { ...rule };
    const evidence = input(report, mutable);
    const selected = deriveReviewSubmissionPolicy(evidence);
    expect(Object.isFrozen(selected)).toBe(true);
    expect(Object.isFrozen(selected.rule)).toBe(true);
    mutable.revision++;
    expect(selected.rule?.revision).toBe(7);
    expect(() => buildReviewSubmissionFields(evidence, selected, true)).toThrow();
    const refreshed = deriveReviewSubmissionPolicy(evidence);
    expect(buildReviewSubmissionFields(evidence, refreshed, true)).toEqual({
      submit_for_review: true,
      review_rule_id: rule.id,
      review_rule_revision: 8
    });
  });

  it("当前依据恢复也不擅自替过去强制重审的选择关掉审核", () => {
    const forced = deriveReviewSubmissionPolicy(input(legacy));
    expect(() => buildReviewSubmissionFields(input(), forced, false)).toThrow();
    expect(buildReviewSubmissionFields(input(), forced, true)).toMatchObject({ submit_for_review: true });
  });

  it("拒绝跨操作复用旧选择，拒绝缺失报告时伪造 false", () => {
    const selected = deriveReviewSubmissionPolicy(input());
    expect(() =>
      buildReviewSubmissionFields(
        { ...input(), operation: operation === "publish" ? "revert" : "publish" },
        selected,
        true
      )
    ).toThrow();
    const missing = { ...input(), latestReport: undefined };
    expect(deriveReviewSubmissionPolicy(missing).forced).toBe(true);
    expect(() => buildReviewSubmissionFields(missing, selected, false)).toThrow();
  });
});
