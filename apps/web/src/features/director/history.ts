/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验 Director 的分页链，并在完整历史中检查所有回复都能解析到目标用户。
 */

import type { InfiniteData } from "@tanstack/react-query";

import type { DirectorMessageResource } from "@narrative-maestro/shared";

import type { DirectorHistoryPage, MessageOrigin } from "./api.ts";
import {
  DirectorHistoryIntegrityError,
  DirectorMessageIndex,
  plainDirectorMessage,
  requireCompleteDirectorTargets,
  type DirectorHistorySnapshot
} from "./message-index.ts";

export { DirectorHistoryIntegrityError } from "./message-index.ts";

export function recordDirectorPageCursor(seen: Set<string | null>, page: DirectorHistoryPage): void {
  seen.add(page.cursor);
  if (page.next_cursor !== null && seen.has(page.next_cursor)) {
    throw new DirectorHistoryIntegrityError("invalid_page_chain");
  }
}

export class DirectorHistory implements DirectorHistorySnapshot {
  readonly messages: DirectorHistorySnapshot["messages"];
  readonly hasNextPage: boolean;
  readonly #origins = new Map<string, MessageOrigin>();
  readonly conversationRevision: number | undefined;
  readonly #index: DirectorMessageIndex;

  constructor(
    { pages, pageParams }: InfiniteData<DirectorHistoryPage, string | null>,
    evidence: readonly Readonly<DirectorMessageResource>[] = [],
    historyUnknown = false,
    readonly includesWorkspace = false
  ) {
    if (pages.length !== pageParams.length) throw new DirectorHistoryIntegrityError("invalid_page_chain");
    this.conversationRevision = pages[0]?.conversationRevision;
    const seenCursors = new Set<string | null>();
    let nextCursor: string | null = null;
    for (const [index, page] of pages.entries()) {
      if (
        pageParams[index] !== nextCursor ||
        page.cursor !== nextCursor ||
        (index > 0 && nextCursor === null)
      ) {
        throw new DirectorHistoryIntegrityError("invalid_page_chain");
      }
      recordDirectorPageCursor(seenCursors, page);
      nextCursor = page.next_cursor;
    }
    const messages = pages.flatMap((page) => page.items);
    this.hasNextPage = historyUnknown || nextCursor !== null;
    try {
      // 同一问答可落在相邻两页，但后到的页面不能为已有回答改签。
      for (const page of pages) {
        for (const origin of page.origins ?? []) {
          const known = this.#origins.get(origin.id);
          if (known && (origin.source !== known.source || origin.executor !== known.executor))
            throw new DirectorHistoryIntegrityError("conflicting_message", origin.id);
          if (!known) this.#origins.set(origin.id, Object.freeze({ ...origin }));
        }
      }
      const raw = new DirectorMessageIndex(messages);
      // 不能用额外证据修补本次完整 GET 的损坏行，否则会掩盖服务端完整性错误。
      if (!this.hasNextPage) requireCompleteDirectorTargets(raw.messages);
      this.#index = raw.merge(includesWorkspace ? evidence : evidence.map(plainDirectorMessage));
      this.messages = this.#index.messages;
    } catch (error) {
      if (!(error instanceof DirectorHistoryIntegrityError)) throw error;
      // 索引拒绝坏行后不会产出可展示的历史。保留本次输入，供当前 turn 冻结冲突双方的证据。
      throw new DirectorHistoryIntegrityError(error.reason, error.messageId, {
        messages,
        includesWorkspace,
        hasNextPage: this.hasNextPage
      });
    }
    Object.freeze(this);
  }

  origin(id: string): MessageOrigin | undefined {
    return this.#origins.get(id);
  }

  messageById(id: string): ReturnType<DirectorMessageIndex["messageById"]> {
    return this.#index.messageById(id);
  }

  replyTarget(replyId: string): ReturnType<DirectorMessageIndex["replyTarget"]> {
    return this.#index.replyTarget(replyId);
  }
}
