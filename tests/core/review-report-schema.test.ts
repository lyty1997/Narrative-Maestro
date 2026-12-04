/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Reviewer 内部报告 schema 的无损形状、轮次归属与失败关闭边界。
 */

import { describe, expect, it } from "vitest";

import { ReviewReportFactSchema, ReviewReportRecordSchema } from "@narrative-maestro/core";

const TENANT_ID = "00000000-0000-7000-8000-000000000001";
const PROJECT_ID = "00000000-0000-7000-8000-000000000002";
const CHAPTER_ID = "00000000-0000-7000-8000-000000000003";
const REPORT_ID = "00000000-0000-7000-8000-000000000004";
const ISSUE_ID = "00000000-0000-7000-8000-000000000005";
const ENTITY_ID = "00000000-0000-7000-8000-000000000006";
const SECOND_ISSUE_ID = "00000000-0000-7000-8000-000000000007";

const VALID_REPORT = {
  id: REPORT_ID,
  tenantId: TENANT_ID,
  projectId: PROJECT_ID,
  chapterId: CHAPTER_ID,
  reviewedChapterRevision: 3,
  reviewedGitRef: "9fceb02",
  reviewedRuleId: "00000000-0000-7000-8000-000000000005",
  reviewedRuleRevision: 1,
  reviewedAuthorIntentIds: [],
  conclusion: "proceed_with_issues",
  overallRecommendation: "local_revise",
  issues: [
    {
      issue_id: ISSUE_ID,
      dimension: "character_behavior",
      severity: "important",
      layer: "textual",
      round: "textual",
      summary: "角色动机与已确认设定不一致。",
      evidence_refs: [
        { kind: "chapter_paragraph", chapter_id: CHAPTER_ID, paragraph_range: [2, 4] },
        { kind: "plot_event", plot_event_id: ENTITY_ID },
        { kind: "plotline", plotline_id: ENTITY_ID },
        { kind: "character", character_id: ENTITY_ID },
        { kind: "outline_node", outline_node_id: ENTITY_ID },
        { kind: "world_rule", world_rule_id: ENTITY_ID },
        { kind: "foreshadowing", foreshadowing_id: ENTITY_ID },
        { kind: "pending_patch", pending_patch_id: ENTITY_ID }
      ],
      metrics: { behavior_consistency_score: 0.42 },
      baseline_ref: { kind: "character", id: ENTITY_ID },
      reasoning_summary: "本章选择与角色已确认的风险偏好相反。",
      suggestion: "补充足以触发该反常选择的新证据。",
      blocks_next_chapter: false
    }
  ],
  crossChapterSignals: [
    {
      kind: "plotline_stagnation",
      metrics: { stagnation_span: 3 },
      refs: [ENTITY_ID]
    }
  ]
} as const;

describe("ReviewReport internal schema", () => {
  it("新报告必须带完整基线；历史记录只允许全部为 NULL", () => {
    const withoutRule = Object.fromEntries(
      Object.entries(VALID_REPORT).filter(([key]) => key !== "reviewedRuleId")
    );
    expect(ReviewReportFactSchema.safeParse(withoutRule).success).toBe(false);
    const legacy = {
      ...VALID_REPORT,
      reviewedRuleId: null,
      reviewedRuleRevision: null,
      reviewedAuthorIntentIds: null,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      deletedAt: null
    };
    expect(ReviewReportRecordSchema.safeParse(legacy).success).toBe(true);
    expect(
      ReviewReportRecordSchema.safeParse({ ...legacy, reviewedRuleId: VALID_REPORT.reviewedRuleId }).success
    ).toBe(false);
  });
  it("完整 issues/evidence/metrics/signals 无损通过", () => {
    expect(ReviewReportFactSchema.parse(VALID_REPORT)).toEqual(VALID_REPORT);
  });

  it("textual 报告省略 crossChapterSignals 时明确规范化为空数组", () => {
    const textual = Object.fromEntries(
      Object.entries(VALID_REPORT).filter(([key]) => key !== "crossChapterSignals")
    );
    expect(ReviewReportFactSchema.parse(textual).crossChapterSignals).toEqual([]);
  });

  it("只有一条 important issue 时不强制 proceed_with_issues", () => {
    expect(
      ReviewReportFactSchema.parse({
        ...VALID_REPORT,
        conclusion: "pass",
        overallRecommendation: "continue"
      }).conclusion
    ).toBe("pass");
  });

  it.each([
    {
      name: "dimension 与 layer 错位",
      value: {
        ...VALID_REPORT,
        issues: [{ ...VALID_REPORT.issues[0], dimension: "pacing", layer: "textual", round: "textual" }]
      }
    },
    {
      name: "issue 缺少证据",
      value: { ...VALID_REPORT, issues: [{ ...VALID_REPORT.issues[0], evidence_refs: [] }] }
    },
    {
      name: "paragraph range 倒置",
      value: {
        ...VALID_REPORT,
        issues: [
          {
            ...VALID_REPORT.issues[0],
            evidence_refs: [{ kind: "chapter_paragraph", chapter_id: CHAPTER_ID, paragraph_range: [4, 2] }]
          }
        ]
      }
    },
    {
      name: "evidence 混入未知字段",
      value: {
        ...VALID_REPORT,
        issues: [
          {
            ...VALID_REPORT.issues[0],
            evidence_refs: [{ kind: "plot_event", plot_event_id: ENTITY_ID, raw_text: "不应落库" }]
          }
        ]
      }
    },
    {
      name: "JSON 字符串含 NUL",
      value: { ...VALID_REPORT, crossChapterSignals: [{ note: "bad\u0000signal" }] }
    },
    {
      name: "报告混入未知顶层字段",
      value: { ...VALID_REPORT, wire_conclusion: "pass" }
    },
    {
      name: "pass 结论包含阻塞问题",
      value: {
        ...VALID_REPORT,
        conclusion: "pass",
        overallRecommendation: "continue",
        issues: [{ ...VALID_REPORT.issues[0], severity: "blocking", blocks_next_chapter: true }]
      }
    },
    {
      name: "pass 结论包含多条重要问题",
      value: {
        ...VALID_REPORT,
        conclusion: "pass",
        overallRecommendation: "continue",
        issues: [VALID_REPORT.issues[0], { ...VALID_REPORT.issues[0], issue_id: SECOND_ISSUE_ID }]
      }
    },
    {
      name: "阻塞问题未显式阻塞下一章",
      value: {
        ...VALID_REPORT,
        conclusion: "must_revise",
        issues: [{ ...VALID_REPORT.issues[0], severity: "blocking", blocks_next_chapter: false }]
      }
    }
  ])("拒绝 $name", ({ value }) => {
    expect(ReviewReportFactSchema.safeParse(value).success).toBe(false);
  });
});
