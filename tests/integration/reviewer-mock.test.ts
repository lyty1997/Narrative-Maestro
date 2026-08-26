/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证非生产 Reviewer mock 遵守空正文与当前可见段落证据边界。
 */

import { describe, expect, it } from "vitest";

import { ReviewerTextualOutputSchema } from "@narrative-maestro/core";

import { deterministicReviewerMockContent } from "../../apps/api/src/lib/reviewer-mock.ts";

const CHAPTER_ID = "00000000-0000-7000-8000-000000000001";
const HEADER = `## 当前审核章节（第 3 章）\nchapter_id=${CHAPTER_ID}\ngit_ref=${"a".repeat(40)}`;

describe("Reviewer deterministic mock", () => {
  it("空正文返回服务端要求的固定结论且不伪造 paragraph evidence", () => {
    const output = ReviewerTextualOutputSchema.parse(
      JSON.parse(
        deterministicReviewerMockContent([
          { role: "system", content: "review" },
          { role: "user", content: `${HEADER}\nbody_status=empty\n正文为空，无可引用段落。` }
        ])
      )
    );

    expect(output).toEqual({
      conclusion: "must_revise",
      overall_recommendation: "rewrite_chapter",
      issues: []
    });
  });

  it("continuation 从 P2 开始时所有 issue 只引用本片真实可见的 P2", () => {
    const output = ReviewerTextualOutputSchema.parse(
      JSON.parse(
        deterministicReviewerMockContent([
          { role: "system", content: "review" },
          {
            role: "user",
            content: `${HEADER}\nbody_status=content\n[P2] [chars 8-20] 后续切片正文。\n[P3] 下一段。`
          }
        ])
      )
    );

    expect(output.issues).toHaveLength(3);
    expect(output.issues.every((issue) => issue.evidence_refs[0]?.paragraph_range[0] === 2)).toBe(true);
  });
});
