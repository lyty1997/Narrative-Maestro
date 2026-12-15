/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在编辑期内核对登录归属、项目访问及审核或回退对本页工作稿的借用。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { fetchCurrentAuthSession } from "../auth/api.ts";
import { chapterPartition, type ChapterPartition } from "../chapters/chapter-lock.ts";
import type { ChapterEditorAccess } from "../chapters/chapter-writing.ts";
import { DraftReadMismatchError, matchesChapterDraft } from "../chapters/draft-read.ts";
import { ChapterDetailContractError } from "../chapters/detail-api.ts";
import type { ChapterWriteLease } from "../chapters/write-access.ts";
import type { ReviewDraft } from "../reviewer/decision-authority.ts";
import { fetchProjectDetail } from "../workspace/api.ts";
import type { DraftHold } from "./draft-hold.ts";
import type { DraftSync } from "./draft-sync.ts";
import type { LocalDraftStore } from "./local-drafts.ts";
import { sameEditorScope } from "./startup.ts";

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
