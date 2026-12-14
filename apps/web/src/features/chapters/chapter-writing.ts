/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在已认证的章节工作台共享短期独占权与只读草稿来源，分离查看和决定资格。
 */

import type { AuthMeResponse, ChapterResource } from "@narrative-maestro/shared";
import { getDefaultAuthEpochCoordinator } from "../../api/browser-auth-epoch-platform.ts";
import { LocalDraftStore } from "../editor/local-drafts.ts";
import type { ReviewAccess, ReviewDraft } from "../reviewer/decision-authority.ts";
import { ChapterLock, chapterPartition, ChapterLockUnavailableError } from "./chapter-lock.ts";
import { DraftReadMismatchError, matchesChapterDraft, readChapterDraft } from "./draft-read.ts";
import type { ChapterRoute } from "./use-chapter-detail.ts";
import type { AcquireChapterWrite, ChapterWriteLease } from "./write-access.ts";

export class ChapterWriting implements ReviewAccess {
  #store: LocalDraftStore | undefined;
  constructor(
    readonly route: ChapterRoute,
    private readonly session: AuthMeResponse | null
  ) {}

  // 普通阅读不占用锁。首次操作绑定已验证的账号与本次登录，不随下一次登录迁移。
  get store(): LocalDraftStore {
    if (!this.session) throw new ChapterLockUnavailableError();
    if (!this.#store) {
      const auth = getDefaultAuthEpochCoordinator();
      const epoch = auth.captureLease();
      const lock = new ChapterLock(chapterPartition(this.session, epoch.epochId, this.route), () => {
        auth.assertCurrent(epoch);
        return true;
      });
      this.#store = new LocalDraftStore(lock);
    }
    return this.#store;
  }

  readonly acquire: AcquireChapterWrite = (signal) => this.store.lock.acquire(signal);

  async preview(chapter: Readonly<ChapterResource>, signal: AbortSignal): Promise<string | null> {
    const { lock } = this.store;
    if (
      !lock.canRead() ||
      chapter.id.toLowerCase() !== this.route.chapterId ||
      chapter.project_id.toLowerCase() !== this.route.projectId
    )
      throw new DraftReadMismatchError();
    if (!chapter.has_unpublished_draft) return null;
    const draft = await readChapterDraft(this.route.chapterId, signal);
    if (!lock.canRead() || !matchesChapterDraft(chapter, draft)) throw new DraftReadMismatchError();
    return draft.draft_content_temp;
  }

  async readDraft(
    lease: ChapterWriteLease,
    chapter: Readonly<ChapterResource>,
    signal: AbortSignal
  ): Promise<ReviewDraft> {
    const store = this.store;
    if (!store.lock.owns(lease)) return { kind: "unsafe" };
    const markdown = await this.preview(chapter, signal);
    const isCurrent = (): boolean => {
      if (!store.lock.owns(lease)) return false;
      const copies = store.read();
      // 独立审核页没有编辑器的启动裁决与内存备份证明，不能擅自忽略或载入本地工作稿。
      return copies.kind === "ready" && !copies.working;
    };
    return isCurrent() ? { kind: "protected", markdown, isCurrent } : { kind: "unsafe" };
  }
}
