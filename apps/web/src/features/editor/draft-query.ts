/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将草稿保存与有读取证明的两种章节详情及专用草稿缓存对账。
 */

import { createUuidV7, type DraftResource } from "@narrative-maestro/shared";
import { QueryObserver, type QueryClient } from "@tanstack/react-query";
import { waitForOperation } from "../../api/operation-utils.ts";
import { removeChapterDraft, withQueryReadTimeout } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import type { ChapterPartition } from "../chapters/chapter-lock.ts";
import { DraftReadMismatchError, readChapterDraft } from "../chapters/draft-read.ts";
import { refreshChapterAfterWrite } from "../chapters/refresh-after-write.ts";
import { readCurrentChapterDetail } from "../chapters/use-chapter-detail.ts";
import { sendDraft, type DraftPorts } from "./draft-transport.ts";
import { consistentEditorRead, sameEditorScope, type EditorRead } from "./startup.ts";

// 结构共享可能把新读到的同内容副本复用为原对象。缓存的归属取决于哪一次读取提交了它。
const holders = new WeakMap<object, symbol>();

export interface DraftQuery extends DraftPorts {
  readonly release: () => void;
}

/** 仅在本页核实的读取范围内保留 L2。清理只处理自己最后一次提交的缓存。 */
export function createDraftQuery(client: QueryClient, scope: ChapterPartition): DraftQuery {
  const key = qk.chapterDraft(scope.chapterId);
  const token = Symbol();
  const entry = () => client.getQueryCache().find({ queryKey: key, exact: true });
  const isOwner = (): boolean => {
    const query = entry();
    return !!query && holders.get(query) === token;
  };
  let retired = false;
  const subscriptions: (() => void)[] = [];
  const releaseReads = (): void => {
    for (const stop of subscriptions.splice(0)) stop();
  };
  const retainReads = (hasContent: boolean): void => {
    // 编辑期间保留已核实的查询，避免闲置时被回收。禁用自动读取，不能额外发出 GET。
    releaseReads();
    const keys = [key, qk.chapter(scope.chapterId, false)];
    if (hasContent) keys.push(qk.chapter(scope.chapterId, true));
    for (const queryKey of keys) {
      const query = client.getQueryCache().find({ queryKey, exact: true });
      if (query)
        subscriptions.push(
          new QueryObserver(client, { ...query.options, queryKey, enabled: false }).subscribe(() => undefined)
        );
    }
  };
  let owned: Readonly<DraftResource> | undefined;
  const active = (): boolean => !retired && !isRetiredSessionQueryClient(client);
  const detail = (content: boolean) => readCurrentChapterDetail(client, scope, content, "command");
  const cached = () => client.getQueryData<Readonly<DraftResource>>(key);

  return {
    send: sendDraft,
    current(expected): boolean {
      if (!active() || !isOwner() || !sameEditorScope(scope, expected.scope)) return false;
      const metadata = detail(false);
      const chapter = metadata?.git_ref ? detail(true) : metadata;
      const draft = cached();
      const state = client.getQueryState(key);
      if (
        !metadata ||
        !chapter ||
        !draft ||
        !owned ||
        owned !== draft ||
        state?.status !== "success" ||
        state.fetchStatus !== "idle" ||
        state.isInvalidated
      )
        return false;
      return (
        consistentEditorRead({ scope, metadata, chapter, draft }) &&
        expected.status === chapter.status &&
        expected.baseline.chapter_revision === chapter.revision &&
        expected.baseline.base_git_ref === chapter.git_ref &&
        expected.baseline.draft_revision === draft.draft_revision &&
        expected.published === (chapter.content_markdown ?? null) &&
        expected.draft.draft_content_temp === draft.draft_content_temp &&
        expected.draft.draft_base_chapter_revision === draft.draft_base_chapter_revision &&
        expected.draft.draft_base_git_ref === draft.draft_base_git_ref &&
        expected.draft.draft_session_id === draft.draft_session_id
      );
    },
    async reread(owner, traceId = createUuidV7()): Promise<EditorRead> {
      return withQueryReadTimeout(owner, async (signal) => {
        if (!active()) throw new DraftReadMismatchError();
        const metadata = await waitForOperation(
          refreshChapterAfterWrite(client, scope, signal, traceId),
          signal
        );
        const chapter = metadata.git_ref ? detail(true) : metadata;
        if (!chapter || !active()) throw new DraftReadMismatchError();
        const draft = await readChapterDraft(scope.chapterId, signal);
        const read = { scope, metadata, chapter, draft };
        signal.throwIfAborted();
        if (
          !active() ||
          !consistentEditorRead(read) ||
          detail(false) !== metadata ||
          (metadata.git_ref !== null && detail(true) !== chapter)
        )
          throw new DraftReadMismatchError();
        // 迟到的 GET 不得把较新读取的草稿版本改小。收到可信整份 DTO 才提交，不合成草稿。
        const previous = cached();
        if (previous && previous.draft_revision > draft.draft_revision) throw new DraftReadMismatchError();
        owned = client.setQueryData<Readonly<DraftResource>>(key, draft);
        const query = entry();
        if (!query || !owned) throw new DraftReadMismatchError();
        holders.set(query, token);
        retainReads(metadata.git_ref !== null);
        return read;
      });
    },
    release(): void {
      releaseReads();
      if (active() && isOwner() && owned && owned === cached()) removeChapterDraft(client, scope.chapterId);
      owned = undefined;
      retired = true;
    }
  };
}
