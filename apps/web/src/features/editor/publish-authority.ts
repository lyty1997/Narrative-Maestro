/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将发布操作绑定到本章已核验的两种详情、按原章核验的安排及真实写后读取。
 */

import type { QueryClient } from "@tanstack/react-query";
import { equalOperationJson } from "../../api/operation-utils.ts";
import type { ReviewSubmissionInput } from "../chapters/review-submission-policy.ts";
import { readCurrentChapterDetail } from "../chapters/use-chapter-detail.ts";
import { readCurrentChapterPlan, readFreshChapterPlan } from "../rules/chapter-plan.ts";
import { refreshWrittenVersion, retireVersionWrite, type VersionRead } from "../versions/refresh-version.ts";
import { sendPublish, type PublishOperation } from "./publish-api.ts";
import type { PublishReceipt } from "./publish-refresh.ts";
import type { EditorSnapshot } from "./startup.ts";

export class PublishChangedError extends Error {
  override readonly name = "PublishChangedError";
  constructor(message = "正文、本章安排或编辑权限已变化，请查看最新内容后再保存。") {
    super(message);
  }
}

export interface PublishPorts {
  readonly readRule: (seen: EditorSnapshot, signal: AbortSignal) => Promise<void>;
  readonly basis: (seen: EditorSnapshot) => ReviewSubmissionInput;
  readonly send: typeof sendPublish;
  readonly refresh: (receipt: PublishReceipt, signal: AbortSignal) => Promise<VersionRead>;
  readonly retire: (operation: PublishOperation) => void;
}

export function createPublishPorts(client: QueryClient): PublishPorts {
  const checked = (seen: EditorSnapshot) => {
    const chapter = readCurrentChapterDetail(client, seen.scope, false, "command");
    const content = readCurrentChapterDetail(client, seen.scope, true, "command");
    // 打开弹窗时允许同一份输入的自动保存正常推进草稿版本，正式版与审核依据不可拼接。
    if (
      !chapter ||
      !content ||
      chapter.status !== seen.status ||
      chapter.revision !== seen.baseline.chapter_revision ||
      chapter.git_ref !== seen.baseline.base_git_ref ||
      content.content_markdown !== seen.published ||
      content.status !== chapter.status ||
      content.revision !== chapter.revision ||
      content.git_ref !== chapter.git_ref ||
      !equalOperationJson(chapter.latest_review, content.latest_review) ||
      (chapter.latest_review && chapter.latest_review.chapter_id.toLowerCase() !== seen.scope.chapterId)
    )
      throw new PublishChangedError();
    return chapter;
  };
  return {
    async readRule(seen, signal) {
      await readFreshChapterPlan(client, checked(seen), signal);
      signal.throwIfAborted();
    },
    basis(seen) {
      const chapter = checked(seen);
      const rule = readCurrentChapterPlan(client, chapter)?.rule;
      if (!rule) throw new PublishChangedError("暂时无法确认本章安排。请刷新「章节安排」后再保存。");
      return { operation: "publish", latestReport: chapter.latest_review, currentRule: rule };
    },
    send: sendPublish,
    refresh: (receipt, signal) => refreshWrittenVersion(client, receipt, signal),
    retire: (operation) => {
      retireVersionWrite(client, operation);
    }
  };
}
