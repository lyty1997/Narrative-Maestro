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
        summary: "这几句话读起来节奏有些像。",
        evidence_refs: [evidenceRef],
        reasoning_summary: "相邻的句子长短相近，停顿也在相似的位置。",
        suggestion: "试着把最紧张的那一刻单独写成一句短句。",
        blocks_next_chapter: false
      },
      {
        dimension: "character_behavior",
        severity: "important",
        summary: "人物为什么突然改变主意？",
        evidence_refs: [evidenceRef],
        reasoning_summary: "读者看到了人物的决定，还不知道是什么让他下了决心。",
        suggestion: "可以在他行动前，加一个让他犹豫或下定决心的细节。",
        blocks_next_chapter: false
      },
      {
        dimension: "consistency_textual",
        severity: "blocking",
        summary: "这条线索究竟是猜测，还是已经证实了？",
        evidence_refs: [evidenceRef],
        reasoning_summary: "前面用了肯定的语气，后面又像是人物的猜测。",
        suggestion: "如果人物还在猜，可以在第一次提到这条线索时加上“也许”。",
        blocks_next_chapter: true
      }
    ]
  });
}
