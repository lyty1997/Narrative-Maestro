/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为非生产 Reviewer provider 生成符合当前可见切片证据边界的确定性输出。
 */

import type { LlmMessage } from "@narrative-maestro/shared";

export function deterministicReviewerMockContent(messages: readonly Readonly<LlmMessage>[]): string {
  const currentChapter = messages.at(-1)?.content;
  const chapterId =
    currentChapter === undefined
      ? undefined
      : /^## 当前审核章节[^\n]*\nchapter_id=([0-9a-f-]{36})(?:\n|$)/mu.exec(currentChapter)?.[1];
  if (currentChapter === undefined || chapterId === undefined) {
    throw new Error("Reviewer mock prompt 缺少当前 chapter_id 标记");
  }

  const bodyStatus = /^body_status=(empty|content)$/mu.exec(currentChapter)?.[1];
  if (bodyStatus === "empty") {
    return JSON.stringify({
      conclusion: "must_revise",
      overall_recommendation: "rewrite_chapter",
      issues: []
    });
  }
  if (bodyStatus !== "content") {
    throw new Error("Reviewer mock prompt 缺少合法 body_status 标记");
  }

  const paragraphNo = /^\[P(\d+)\](?: \[chars \d+-\d+\])? /mu.exec(currentChapter)?.[1];
  if (paragraphNo === undefined) {
    throw new Error("Reviewer mock 的 content 切片没有可见段落");
  }
  const paragraphRange = [Number(paragraphNo), Number(paragraphNo)] as const;
  const evidenceRef = {
    kind: "chapter_paragraph" as const,
    chapter_id: chapterId,
    paragraph_range: paragraphRange
  };
  return JSON.stringify({
    conclusion: "must_revise",
    overall_recommendation: "local_revise",
    issues: [
      {
        dimension: "style",
        severity: "normal",
        summary: "个别句式节奏略显重复。",
        evidence_refs: [evidenceRef],
        reasoning_summary: "相邻句采用了相似的停顿结构。",
        suggestion: "调整其中一句的长短与落点。",
        blocks_next_chapter: false
      },
      {
        dimension: "character_behavior",
        severity: "important",
        summary: "人物行动动机需要更明确的文本铺垫。",
        evidence_refs: [evidenceRef],
        reasoning_summary: "当前动作转折快于读者可见的动机变化。",
        suggestion: "补充一个可观察的犹豫或触发细节。",
        blocks_next_chapter: false
      },
      {
        dimension: "consistency_textual",
        severity: "blocking",
        summary: "关键线索的前后表述需要统一。",
        evidence_refs: [evidenceRef],
        reasoning_summary: "同一线索在当前段落中的确定程度不一致。",
        suggestion: "统一线索已确认与待验证的措辞。",
        blocks_next_chapter: true
      }
    ]
  });
}
