/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将草稿保存与有读取证明的两种章节详情及专用草稿缓存对账。
 */

import {
  ChapterWorkbenchSchema,
  UuidSchema,
  createUuidV7,
  type DraftResource
} from "@narrative-maestro/shared";
import { QueryObserver, type QueryClient } from "@tanstack/react-query";
import { defineEndpoint, requestJson } from "../../api/client.ts";
import { waitForOperation } from "../../api/operation-utils.ts";
import { removeChapterDraft, withQueryReadTimeout } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { queryInvalidationGeneration } from "../../api/query-policy.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import type { ChapterPartition } from "../chapters/chapter-lock.ts";
import { captureChapterFailure } from "../chapters/chapter-request.ts";
import { needsDraftEligibility } from "../chapters/draft-basis.ts";
import { DraftReadMismatchError, readChapterDraft } from "../chapters/draft-read.ts";
import { refreshChapterAfterWrite } from "../chapters/refresh-after-write.ts";
import { readCurrentChapterDetail } from "../chapters/use-chapter-detail.ts";
import { sendDraft, type DraftPorts } from "./draft-transport.ts";
import { consistentEditorRead, matchesEditorRead, sameEditorDraft, type EditorRead } from "./startup.ts";

const eligibilityEndpoint = defineEndpoint({
  method: "GET",
  path: (id) => "/api/v1/chapters/" + id + "/workbench?include_draft_eligibility=true",
  requestSchema: UuidSchema,
  responseSchema: ChapterWorkbenchSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

async function draftEligibility(client: QueryClient, read: EditorRead, signal: AbortSignal, traceId: string) {
  const { scope, chapter, draft } = read;
  const report = captureChapterFailure(client, scope.chapterId);
  try {
    const { data } = await waitForOperation(
      requestJson(eligibilityEndpoint, {
        input: scope.chapterId,
        context: { signal, traceId }
      }),
      signal
    );
    if (
      data.project_id.toLowerCase() !== scope.projectId ||
      data.chapter_id.toLowerCase() !== scope.chapterId ||
      data.chapter_revision !== chapter.revision ||
      data.git_ref !== chapter.git_ref ||
      !sameEditorDraft(draft, data.draft)
    )
      throw new DraftReadMismatchError();
    return data.draft_editable === true;
  } catch (error) {
    if (!signal.aborted) report(error);
    throw error;
  }
}

// 结构共享可能把新读到的同内容副本复用为原对象。缓存的归属取决于哪一次读取提交了它。
type ConfirmDraft = (draft: Readonly<DraftResource>) => void;
const holders = new WeakMap<object, ConfirmDraft>();

// 专用 GET 不经过 Query 的请求队列。读取中换人、换条目、写入或再次失效都要撤销本轮提交资格。
function draftReadGuard(client: QueryClient, chapterId: string) {
  const entry = () => client.getQueryCache().find({ queryKey: qk.chapterDraft(chapterId), exact: true });
  const query = entry();
  const state = query?.state;
  const generation = query && queryInvalidationGeneration(client, query);
  return {
    query,
    current: () =>
      entry() === query &&
      (!query || (query.state === state && queryInvalidationGeneration(client, query) === generation))
  };
}

/** 只向专用 GET 开始时的持有者交回结果。 */
export function captureDraftConfirmation(client: QueryClient, chapterId: string): ConfirmDraft | undefined {
  const { query, current } = draftReadGuard(client, chapterId);
  if (!query?.state.isInvalidated) return;
  const holder = holders.get(query);
  if (!holder) return;
  return (draft) => {
    if (current() && holders.get(query) === holder) holder(draft);
  };
}

export interface DraftQuery extends DraftPorts {
  readonly release: () => void;
}

/** 仅在本页核实的读取范围内保留 L2。清理只处理自己最后一次提交的缓存。 */
export function createDraftQuery(
  client: QueryClient,
  scope: ChapterPartition,
  onConfirmed?: () => void,
  readOnly = false
): DraftQuery {
  const key = qk.chapterDraft(scope.chapterId);
  const entry = () => client.getQueryCache().find({ queryKey: key, exact: true });
  const isOwner = (): boolean => {
    const query = entry();
    return !!query && holders.get(query) === confirm;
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
  // 证明只属于本次读取的稿件。专用草稿缓存保持原 DTO，不向下一次编辑传递资格。
  let eligibility: Pick<EditorRead, "draftEditable"> = {};
  const active = (): boolean => !retired && !isRetiredSessionQueryClient(client);
  const canRead = (): boolean => active() && (!owned || isOwner());
  const detail = (content: boolean) => readCurrentChapterDetail(client, scope, content, "command");
  const cached = () => client.getQueryData<Readonly<DraftResource>>(key);
  const confirm: ConfirmDraft = (draft) => {
    // 版本操作不能接管编辑会话或替换原工作稿。仅完整匹配时更新读取证明，写入仍须通过 current。
    if (!active() || !isOwner() || !owned || owned !== cached() || !sameEditorDraft(owned, draft)) return;
    owned = client.setQueryData<Readonly<DraftResource>>(key, draft);
    onConfirmed?.();
  };

  return {
    onSessionRetired: (listener) => subscribeSessionQueryClientRetirement(client, listener),
    send: sendDraft,
    current(expected): boolean {
      if (!active() || !isOwner()) return false;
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
      return matchesEditorRead(expected, { scope, metadata, chapter, draft, ...eligibility });
    },
    async reread(owner, traceId = createUuidV7()): Promise<EditorRead> {
      return withQueryReadTimeout(owner, async (signal) => {
        if (!canRead()) throw new DraftReadMismatchError();
        const metadata = await waitForOperation(
          refreshChapterAfterWrite(client, scope, signal, traceId),
          signal
        );
        const chapter = metadata.git_ref ? detail(true) : metadata;
        if (!chapter || !canRead()) throw new DraftReadMismatchError();
        const guard = draftReadGuard(client, scope.chapterId);
        const draft = await readChapterDraft(client, scope.chapterId, signal, traceId);
        const read = { scope, metadata, chapter, draft };
        const checked =
          !readOnly && needsDraftEligibility(chapter)
            ? { draftEditable: await draftEligibility(client, read, signal, traceId) }
            : {};
        signal.throwIfAborted();
        if (
          !canRead() ||
          !guard.current() ||
          !consistentEditorRead(read) ||
          detail(false) !== metadata ||
          (metadata.git_ref !== null && detail(true) !== chapter)
        )
          throw new DraftReadMismatchError();
        // 迟到的 GET 不得把较新读取的草稿版本改小。收到可信整份 DTO 才提交，不合成草稿。
        const previous = cached();
        if (previous && previous.draft_revision > draft.draft_revision) throw new DraftReadMismatchError();
        owned = client.setQueryData<Readonly<DraftResource>>(key, draft);
        eligibility = checked;
        const query = entry();
        if (!query || !owned) throw new DraftReadMismatchError();
        holders.set(query, confirm);
        retainReads(metadata.git_ref !== null);
        return { ...read, ...checked };
      });
    },
    release(): void {
      releaseReads();
      const query = entry();
      if (query && holders.get(query) === confirm) {
        holders.delete(query);
        if (active() && owned && owned === cached()) removeChapterDraft(client, scope.chapterId);
      }
      owned = undefined;
      retired = true;
    }
  };
}
