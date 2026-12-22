/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证报告投影的版本、排序、历史基线与无副作用边界。
 */

import { ChapterResourceSchema, ReviewReportSummarySchema } from "@narrative-maestro/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { presentReview } from "../../apps/web/src/features/reviewer/report.ts";
import {
  CHAPTER,
  EVENT,
  OTHER,
  PROJECT,
  RULE,
  SHA,
  TASK,
  writerChapter,
  writerReviewed,
  writerReviewing,
  writerRule
} from "../helpers/writer-fixture.ts";

const route = { projectId: PROJECT, chapterId: CHAPTER };
const legacy = ReviewReportSummarySchema.parse(writerReviewed().latest_review);
const report = ReviewReportSummarySchema.parse({
  ...legacy,
  reviewed_rule_id: RULE,
  reviewed_rule_revision: 3,
  reviewed_author_intent_ids: [TASK, OTHER],
  issues: [
    { dimension: "style", summary: "甲", severity: "minor" },
    { dimension: "style", summary: "乙", severity: "major" },
    { dimension: "consistency_textual", summary: "丙", severity: "minor" },
    { dimension: "style", summary: "丁", severity: "blocking" },
    { dimension: "style", summary: "戊", severity: "major" },
    { dimension: "character_behavior", summary: "己", severity: "blocking" }
  ]
});
const chapter = writerReviewed({ latest_review: report });
const invalid = { kind: "unavailable", reason: "invalid" };
const versionChanged = { kind: "unavailable", reason: "version_changed" };

afterEach(() => vi.unstubAllGlobals());

describe("#245 审核报告只读投影", () => {
  it("按三个固定维度与严重程度稳定排序，输出独立冻结的历史事实", () => {
    const wire = ChapterResourceSchema.parse(chapter);
    const before = structuredClone(wire);
    const view = presentReview(route, wire);
    expect(view).toStrictEqual({
      kind: "visible",
      reportId: EVENT,
      reviewedRevision: 5,
      reviewedGitRef: SHA,
      basis: { kind: "recorded", ruleId: RULE, revision: 3, intentIds: [TASK, OTHER] },
      conclusion: "pass",
      groups: [
        {
          dimension: "style",
          issues: [
            { severity: "blocking", summary: "丁" },
            { severity: "major", summary: "乙" },
            { severity: "major", summary: "戊" },
            { severity: "minor", summary: "甲" }
          ]
        },
        { dimension: "character_behavior", issues: [{ severity: "blocking", summary: "己" }] },
        { dimension: "consistency_textual", issues: [{ severity: "minor", summary: "丙" }] }
      ]
    });
    if (view.kind !== "visible" || view.basis.kind !== "recorded") throw new Error("缺少报告");
    expect(wire).toStrictEqual(before);
    expect(Object.isFrozen(wire.latest_review?.issues)).toBe(false);
    wire.latest_review?.reviewed_author_intent_ids?.reverse();
    expect(view.basis.intentIds).toEqual([TASK, OTHER]);
    for (const item of [
      view,
      view.groups,
      view.groups[0],
      view.groups[0]?.issues,
      view.groups[0]?.issues[0],
      view.basis,
      view.basis.intentIds
    ])
      expect(Object.isFrozen(item)).toBe(true);
  });

  it.each(["pass", "needs_revision", "blocked"])(
    "%s 与任意严重程度均无回调、无请求，不引入当前规则、正文和内部字段",
    (conclusion) => {
      const fetch = vi.fn();
      const act = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const raw = {
        ...chapter,
        content_markdown: "正式正文",
        currentRule: writerRule(),
        onDecision: act,
        latest_review: { ...report, conclusion, evidence: "内部证据", reasoning: "内部推理" }
      };
      const view = presentReview(route, raw);
      expect(view).toMatchObject({ kind: "visible", conclusion, basis: { revision: 3 } });
      expect(JSON.stringify(view)).not.toMatch(/正文|内部|decision|currentRule/iu);
      expect(Object.values(view).some((value) => typeof value === "function")).toBe(false);
      expect(presentReview(route, { ...raw, git_ref: "b".repeat(40) })).toStrictEqual(versionChanged);
      expect(presentReview(route, writerReviewed())).toMatchObject({ basis: { kind: "legacy" } });
      expect(fetch).not.toHaveBeenCalled();
      expect(act).not.toHaveBeenCalled();
    }
  );

  it("历史报告与已知零意图区分，全部维度保留空组", () => {
    expect(presentReview(route, writerReviewed())).toMatchObject({
      kind: "visible",
      basis: { kind: "legacy", message: "旧报告没有记录当时审核的版本。" },
      groups: ["style", "character_behavior", "consistency_textual"].map((dimension) => ({
        dimension,
        issues: []
      }))
    });
    expect(
      presentReview(route, { ...chapter, latest_review: { ...report, reviewed_author_intent_ids: [] } })
    ).toMatchObject({ basis: { kind: "recorded", intentIds: [] } });
  });

  it("仅按当前版本解释换版，审核时的 revision 可以更早，缺失引用不能推断为换版", () => {
    const read = (git_ref: string | null, revision: number) =>
      presentReview(route, ChapterResourceSchema.parse({ ...chapter, git_ref, revision }));
    expect(read(SHA, 6).kind).toBe("visible");
    expect(read("b".repeat(40), 6)).toStrictEqual(versionChanged);
    expect(read(null, 6)).toStrictEqual(invalid);
    expect(read(SHA, 9)).toMatchObject({ kind: "visible", reviewedRevision: 5 });
    expect(read(SHA.slice(0, 7), 6)).toStrictEqual(versionChanged);
  });

  it("D3 独立于正文是否可用，正文读取 503 后只读元数据投影仍相同", () => {
    const metadata = presentReview(route, chapter);
    expect(presentReview(route, { ...chapter, content_markdown: "" })).toStrictEqual(metadata);
    expect(presentReview(route, { ...chapter, content_markdown: "甲" })).toStrictEqual(metadata);
    expect(presentReview(route, { ...chapter, contentError: { status: 503 } })).toStrictEqual(metadata);
    expect(metadata).not.toHaveProperty("canDecide");
  });

  it.each([
    writerChapter(),
    writerReviewing(),
    writerChapter({ status: "DRAFTING", draft_substate: "streaming" }),
    ...(["REVISING", "APPROVED", "BLOCKED"] as const).map((status) => writerReviewed({ status }))
  ])("其它状态 %# 不展示即使已有报告", (value) => {
    expect(presentReview(route, value)).toStrictEqual({ kind: "hidden" });
  });

  it("报告缺失与损坏分开，无报告时不显示默认结论", () => {
    expect(presentReview(route, writerChapter({ status: "USER_REVIEW", git_ref: SHA }))).toStrictEqual({
      kind: "unavailable",
      reason: "missing"
    });
    expect(presentReview(route, { ...chapter, latest_review: null })).toStrictEqual(invalid);
  });

  it.each([
    { id: OTHER },
    { project_id: OTHER },
    { git_ref: "broken" },
    { status: "FUTURE" },
    { latest_review: { ...report, chapter_id: OTHER } },
    { latest_review: { ...report, chapter_id: OTHER, reviewed_git_ref: "bbbbbbb" } },
    { latest_review: { ...report, reviewed_git_ref: "x" } },
    { latest_review: { ...report, id: "x" } },
    { latest_review: { ...report, round: "structural" } },
    { latest_review: { ...report, conclusion: "must_rollback" } },
    { latest_review: { ...report, issues: [{ dimension: "structure", severity: "minor", summary: "x" }] } },
    { latest_review: { ...report, issues: [{ dimension: "style", severity: "important", summary: "x" }] } },
    { latest_review: { ...report, reviewed_author_intent_ids: [RULE, RULE.toUpperCase()] } },
    { latest_review: { ...legacy, reviewed_rule_id: RULE } },
    { latest_review: { ...legacy, reviewed_rule_revision: 1, reviewed_author_intent_ids: [] } }
  ])("无效输入 %# 优先于换版提示", (changes) => {
    expect(presentReview(route, { ...chapter, ...changes })).toStrictEqual(invalid);
    expect(presentReview(route, { ...chapter, git_ref: "bbbbbbb", ...changes })).toStrictEqual(invalid);
  });
});
