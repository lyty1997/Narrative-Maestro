/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供使用共享读取契约的同一章三层正文与不可变本地凭据样本。
 */

import type { ChapterResource, DraftResource } from "@narrative-maestro/shared";
import type {
  LocalCopies,
  PublishedBackup,
  WorkingCopy
} from "../../apps/web/src/features/editor/draft-record.ts";
import type { LocalRead } from "../../apps/web/src/features/editor/local-drafts.ts";
import type { StartupInput } from "../../apps/web/src/features/editor/startup.ts";
import { draftSamples } from "./draft-fixture.ts";
import { input, partition } from "./local-drafts.ts";
import { EVENT, RULE, SHA, writerChapter } from "./writer-fixture.ts";

export const official = "* 正式版 A\r\n* 远山𠮷\n";
export const pending: WorkingCopy = Object.freeze({
  ...input,
  generation: EVENT,
  auth_epoch: partition.authEpoch,
  last_local_save_at: 100,
  attempts: 0,
  sync_status: "pending_save"
});
export const backup: PublishedBackup = Object.freeze({
  ...pending,
  base_git_ref: SHA,
  draft_revision: 2,
  generation: RULE,
  content: "上一次发布的本地备份",
  last_synced_at: 90,
  sync_status: "committed_to_git"
});

export function localRead(
  working: WorkingCopy | null = null,
  committed: PublishedBackup | null = null
): LocalCopies {
  return Object.freeze({
    kind: "ready",
    scope: partition,
    working: working && Object.freeze({ ...working }),
    backup: committed && Object.freeze({ ...committed })
  });
}

export function startup(
  local: LocalRead = localRead(),
  draft: DraftResource = draftSamples.known,
  changes: Partial<ChapterResource> = {}
): StartupInput {
  const chapter = writerChapter({
    status: "USER_REVIEW",
    revision: 7,
    git_ref: SHA,
    draft_revision: draft.draft_revision,
    draft_updated_at: draft.draft_updated_at,
    has_unpublished_draft: draft.has_unpublished_draft,
    content_markdown: official,
    ...changes
  });
  if (chapter.git_ref === null) delete chapter.content_markdown;
  const metadata = { ...chapter };
  delete metadata.content_markdown;
  return {
    scope: partition,
    identity: partition,
    authorised: true,
    exclusive: true,
    ...(chapter.status === "BACKLOG" && { draftEditable: true }),
    metadata,
    chapter,
    draft,
    local
  };
}
