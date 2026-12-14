/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在编辑期内核对登录归属、项目访问及审核或回退对本页工作稿的借用。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import { hashKey, matchQuery, type QueryClient } from "@tanstack/react-query";
import { ApiClientContractError, ApiError } from "../../api/client.ts";
import { chapterReadPrefixes, qk } from "../../api/query-keys.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { fetchCurrentAuthSession } from "../auth/api.ts";
import { chapterPartition, type ChapterPartition } from "../chapters/chapter-lock.ts";
import { observeChapterRequests } from "../chapters/chapter-request.ts";
import type { ChapterEditorAccess } from "../chapters/chapter-writing.ts";
import { DraftReadMismatchError, matchesChapterDraft } from "../chapters/draft-read.ts";
import { ChapterDetailContractError, ChapterProjectMismatchError } from "../chapters/detail-api.ts";
import {
  isTemporaryChapterReadFailure,
  readCurrentChapterDetail,
  type ChapterRoute
} from "../chapters/use-chapter-detail.ts";
import type { ChapterWriteLease } from "../chapters/write-access.ts";
import type { ReviewDraft } from "../reviewer/decision-authority.ts";
import { fetchProjectDetail } from "../workspace/api.ts";
import type { DraftHold } from "./draft-hold.ts";
import type { DraftSync } from "./draft-sync.ts";
import type { LocalDraftStore } from "./local-drafts.ts";
import { sameEditorScope } from "./startup.ts";

/** 章节不可访问或归属不明时，连只读模式也要撤下。临时网络故障和 CSRF 失败不证明撤权。 */
export function lostEditorAccess(error: unknown): boolean {
  if (isTemporaryChapterReadFailure(error)) return false;
  return (
    error instanceof ChapterProjectMismatchError ||
    error instanceof ChapterDetailContractError ||
    (error instanceof ApiError &&
      (error.errorCode === "chapter.not_found" || error.errorCode === "project.not_found"))
  );
}

/** 详情的两个模式都能发现撤权。直接检查提交事件，避免 React 合并后续刷新而漏掉第一次失效。 */
export function observeEditorAccess(
  client: QueryClient,
  route: ChapterRoute,
  revoke: () => void
): () => void {
  const metadata = hashKey(qk.chapter(route.chapterId, false));
  const body = hashKey(qk.chapter(route.chapterId, true));
  const stopRequests = observeChapterRequests(client, route.chapterId, (error) => {
    if (lostEditorAccess(error) || error instanceof DraftReadMismatchError) revoke();
  });
  const stopQueries = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const key = event.query.queryHash;
    if (key !== metadata && key !== body) {
      // 版本缺失、规则不存在不代表撤权。只有归属本章或项目的明确访问错误才终止查看。
      if (
        event.action.type === "error" &&
        lostEditorAccess(event.action.error) &&
        [
          ...chapterReadPrefixes(route.chapterId),
          qk.rulesRoot(route.projectId),
          qk.outlineTree(route.projectId),
          qk.project(route.projectId)
        ].some((queryKey) => matchQuery({ queryKey }, event.query))
      )
        revoke();
      return;
    }
    if (event.action.type === "error") {
      const error: unknown = event.action.error;
      if (
        lostEditorAccess(error) ||
        (error instanceof ApiClientContractError && !isTemporaryChapterReadFailure(error))
      )
        revoke();
    } else if (event.action.type === "success") {
      try {
        readCurrentChapterDetail(client, route, key === body);
      } catch (error) {
        if (!lostEditorAccess(error)) throw error;
        revoke();
      }
    }
  });
  return () => {
    stopRequests();
    stopQueries();
  };
}

export async function verifyEditorAccess(scope: ChapterPartition, signal: AbortSignal): Promise<void> {
  const context = createQueryOperationContextOwner()(signal);
  const session = await fetchCurrentAuthSession(context);
  signal.throwIfAborted();
  if (!sameEditorScope(scope, chapterPartition(session, scope.authEpoch, scope)))
    throw new ChapterDetailContractError("登录身份已变化，请重新进入工作台。");
  await fetchProjectDetail({ project_id: scope.projectId }, context);
  signal.throwIfAborted();
}

/** 借用期间不能再接收输入，避免确认的是 B，实际保全的是另一代。归还不释放编辑主锁。 */
export function editorAccess(
  sync: DraftSync,
  store: LocalDraftStore,
  lease: ChapterWriteLease,
  canLend: () => boolean,
  setBorrowed: (busy: boolean) => void
): ChapterEditorAccess {
  let borrowed: DraftHold | null = null;
  return {
    subscribe: sync.subscribe,
    localGeneration() {
      const state = sync.getSnapshot();
      return state.kind === "ready" && state.dirty && state.edit && sync.recoverable()
        ? state.edit.generation
        : null;
    },
    borrow() {
      if (borrowed || !canLend() || !sync.preserve() || !sync.isProtected())
        throw new DraftReadMismatchError("请先回到编辑器，核实工作稿已保全且没有待处理的操作。");
      const state = sync.getSnapshot();
      if (state.kind !== "ready") return null;
      const held = sync.hold(state);
      if (!held) return null;
      const loan = store.lock.borrow(lease);
      if (!loan) {
        held.resume();
        return null;
      }
      borrowed = held;
      loan.signal.addEventListener(
        "abort",
        () => {
          borrowed = null;
          held.resume();
          setBorrowed(false);
        },
        { once: true }
      );
      setBorrowed(true);
      return loan;
    },
    work(chapter: Readonly<ChapterResource>, cloud: string | null): ReviewDraft {
      const state = sync.getSnapshot();
      if (state.kind !== "ready" || !state.edit) return { kind: "unsafe" };
      const { snapshot, dirty, edit } = state;
      const held = borrowed;
      const isCurrent = (): boolean =>
        sync.getSnapshot() === state &&
        borrowed === held &&
        (held ? held.current() && held.available() && (!dirty || held.exact()) : sync.isProtected());
      if (
        !isCurrent() ||
        chapter.revision !== snapshot.baseline.chapter_revision ||
        chapter.git_ref !== snapshot.baseline.base_git_ref ||
        !matchesChapterDraft(chapter, snapshot.draft) ||
        snapshot.draft.draft_content_temp !== cloud
      )
        return { kind: "unsafe" };
      return { kind: "protected", markdown: dirty ? edit.content : cloud, isCurrent };
    }
  };
}
