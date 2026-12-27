/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从已锁定或刚完成版本比对的记录构造可复查原件，不从最后保存人推算来源。
 */

import type { ChapterRecord, OutlineRecord, RuleRecord, SourceRange } from "../domain/records.ts";
import type { MaterialCopy } from "../repositories/material-history.ts";

export function entireText(
  text: string | null,
  source: "author" | "unknown" = "unknown"
): readonly SourceRange[] {
  return text ? [{ start: 0, end: Array.from(text).length, source }] : [];
}
export function manuscriptCopy(row: ChapterRecord): MaterialCopy {
  const {
    id,
    projectId,
    draftRevision,
    revision,
    draftContentTemp,
    currentVersionId,
    gitRef,
    draftSessionId,
    draftBaseChapterRevision,
    draftBaseGitRef
  } = row;
  return {
    original: {
      kind: "manuscript",
      id,
      projectId,
      revision: draftRevision,
      chapterRevision: revision,
      versionId: currentVersionId,
      gitRef,
      content: draftContentTemp,
      // 锁内即时快照与随后从 PostgreSQL uuid 列读回的原件必须逐字段一致。
      draftSessionId: draftSessionId?.toLowerCase() ?? null,
      draftBaseChapterRevision,
      draftBaseGitRef
    },
    sourceRanges: row.draftSources ?? entireText(draftContentTemp)
  };
}
export function outlineCopy(row: OutlineRecord): MaterialCopy {
  const { id, projectId, revision, orderIndex, parentId, nodeType, title, body, metadata } = row;
  return {
    original: {
      kind: "outline",
      id,
      projectId,
      revision,
      orderIndex,
      parentId,
      nodeType,
      title,
      body,
      metadata
    },
    sourceRanges: entireText(body)
  };
}
export function planCopy(row: RuleRecord): MaterialCopy {
  const {
    id,
    projectId,
    revision,
    volumeId,
    chapterNumber,
    detailedOutline,
    writingConstraints,
    hookDesign
  } = row;
  return {
    original: {
      kind: "chapter_plan",
      id,
      projectId,
      revision,
      volumeId,
      chapterNumber,
      detailedOutline,
      writingConstraints,
      hookDesign
    },
    sourceRanges: entireText(detailedOutline)
  };
}
export function handWrittenSources(before: ChapterRecord, text: string): readonly SourceRange[] {
  if (before.draftContentTemp === text) return before.draftSources ?? entireText(text);
  const known =
    before.draftContentTemp === null
      ? before.gitRef === null
      : before.draftSources?.every((span) => span.source === "author");
  return entireText(text, known ? "author" : "unknown");
}
