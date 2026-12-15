/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：回退写后核实正式版、版本列表与保留草稿，独立识别已推进的章节。
 */

import type { ChapterResource, ChapterVersionResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import { UncommittedQueryError } from "../../api/query-cache.ts";
import { draftBaseStatus } from "../chapters/draft-read.ts";
import { refreshWrittenVersion, matchesVersionState } from "./refresh-version.ts";
import type { RevertOperation } from "./revert-api.ts";

export interface RevertReceipt {
  readonly operation: RevertOperation;
  readonly version: Readonly<ChapterVersionResource>;
}
export interface RevertResult extends RevertReceipt {
  readonly current: string;
  readonly revision: number;
  readonly draftRevision: number;
  readonly draft: ReturnType<typeof draftBaseStatus>;
}

function verifyCurrent(
  receipt: RevertReceipt,
  chapter: Readonly<ChapterResource>,
  content: Readonly<ChapterResource>
): string {
  const { operation, version } = receipt;
  if (
    !chapter.git_ref ||
    !matchesVersionState(receipt, chapter, operation.previous, operation.previousStatus, "chapter_revert") ||
    (chapter.git_ref === version.sha && content.content_markdown !== operation.targetMarkdown)
  )
    throw new UncommittedQueryError("回退后的章节、正文或审核状态与回执不一致。");
  return chapter.git_ref;
}

export async function refreshRevert(
  client: QueryClient,
  receipt: RevertReceipt,
  owner: AbortSignal
): Promise<RevertResult> {
  const read = await refreshWrittenVersion(client, receipt, owner);
  owner.throwIfAborted();
  if (!read.current()) throw new UncommittedQueryError("核对回退时章节已变化。");
  const { chapter, content, draft } = read;
  const current = verifyCurrent(receipt, chapter, content);
  const origin = draftBaseStatus(chapter, draft);
  // 不重审且沿用原版本时，编辑器仍持有同一份草稿。换版或重审必须沿原流程重新裁决。
  if (
    chapter.revision === receipt.operation.revision &&
    (origin === "current" || origin === "empty") &&
    draftBaseStatus(content, draft) === origin
  )
    read.confirmDraft();
  return Object.freeze({
    ...receipt,
    current,
    revision: chapter.revision,
    draftRevision: chapter.draft_revision,
    draft: origin
  });
}
