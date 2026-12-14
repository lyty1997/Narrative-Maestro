/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在已认证的章节工作台共享短期独占权与只读草稿来源，分离查看和决定资格。
 */

import type { AuthMeResponse, ChapterResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import { getDefaultAuthEpochCoordinator } from "../../api/browser-auth-epoch-platform.ts";
import { LocalDraftStore } from "../editor/local-drafts.ts";
import type { ReviewAccess, ReviewDraft } from "../reviewer/decision-authority.ts";
import { ChapterLock, chapterPartition, ChapterLockUnavailableError } from "./chapter-lock.ts";
import { DraftReadMismatchError, matchesChapterDraft, readChapterDraft } from "./draft-read.ts";
import type { ChapterRoute } from "./use-chapter-detail.ts";
import type { AcquireChapterWrite, ChapterWriteLease } from "./write-access.ts";

export interface ChapterEditorAccess {
  /** 只向审核区提供当前可比较的本机修改代次，不经此通道传递正文或写入资格。 */
  readonly subscribe: (listener: () => void) => () => void;
  readonly localGeneration: () => number | null;
  /** 已进入编辑时，只向同页的单次命令借出编辑权。 */
  readonly borrow: () => ChapterWriteLease | null;
  readonly work: (chapter: Readonly<ChapterResource>, cloud: string | null) => ReviewDraft;
}

export function chapterStore(route: ChapterRoute, session: AuthMeResponse): LocalDraftStore {
  const auth = getDefaultAuthEpochCoordinator();
  const epoch = auth.captureLease();
  const lock = new ChapterLock(chapterPartition(session, epoch.epochId, route), () => {
    auth.assertCurrent(epoch);
    return true;
  });
  return new LocalDraftStore(lock);
}

export class ChapterWriting implements ReviewAccess {
  #revoked = false;
  readonly revoked = (): boolean => this.#revoked;
  revoke(): void {
    if (this.#revoked) return;
    this.#revoked = true;
    this.clearForAuthTransition();
    this.#notify();
  }
  #editor: ChapterEditorAccess | undefined;
  #pending = false;
  readonly sidebarPending = (): boolean => this.#pending;
  setSidebarPending(value: boolean): void {
    if (!this.#editor || this.#pending === value) return;
    this.#pending = value;
    this.#notify();
  }
  readonly #listeners = new Set<() => void>();
  readonly localGeneration = (): number | null => this.#editor?.localGeneration() ?? null;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  readonly #notify = (): void => {
    for (const listener of this.#listeners) listener();
  };
  #store: LocalDraftStore | undefined;
  constructor(
    private readonly client: QueryClient,
    readonly route: ChapterRoute,
    private readonly session: AuthMeResponse | null
  ) {}

  // 普通阅读不占用锁。首次操作绑定已验证的账号与本次登录，不随下一次登录迁移。
  get store(): LocalDraftStore {
    if (this.#revoked || !this.session) throw new ChapterLockUnavailableError();
    return (this.#store ??= chapterStore(this.route, this.session));
  }

  clearForAuthTransition(): void {
    this.#store?.clearForAuthTransition();
    this.#pending = false;
    this.#editor = undefined;
  }

  attach(editor: ChapterEditorAccess): () => void {
    if (this.#editor) throw new ChapterLockUnavailableError();
    this.#editor = editor;
    const stop = editor.subscribe(this.#notify);
    this.#notify();
    return () => {
      stop();
      if (this.#editor === editor) {
        this.#pending = false;
        this.#editor = undefined;
        this.#notify();
      }
    };
  }

  readonly acquire: AcquireChapterWrite = async (signal) => {
    if (signal.aborted || this.#revoked) return null;
    // 回退或决定可能切换章节状态。侧栏本地输入未决时，不允许借出编辑权。
    if (this.#pending) throw new DraftReadMismatchError("请先处理本章创作意图中的修改。");
    return this.#editor ? this.#editor.borrow() : this.store.lock.acquire(signal);
  };

  async #cloud(chapter: Readonly<ChapterResource>, signal: AbortSignal): Promise<string | null> {
    const { lock } = this.store;
    if (
      !lock.canRead() ||
      chapter.id.toLowerCase() !== this.route.chapterId ||
      chapter.project_id.toLowerCase() !== this.route.projectId
    )
      throw new DraftReadMismatchError();
    if (!chapter.has_unpublished_draft) return null;
    const draft = await readChapterDraft(this.client, this.route.chapterId, signal);
    if (!lock.canRead() || !matchesChapterDraft(chapter, draft)) throw new DraftReadMismatchError();
    return draft.draft_content_temp;
  }

  async preview(chapter: Readonly<ChapterResource>, signal: AbortSignal): Promise<string | null> {
    const editor = this.#editor;
    const cloud = await this.#cloud(chapter, signal);
    signal.throwIfAborted();
    if (editor !== this.#editor) throw new DraftReadMismatchError();
    if (!editor) return cloud;
    const work = editor.work(chapter, cloud);
    if (work.kind !== "protected" || !work.isCurrent()) throw new DraftReadMismatchError();
    return work.markdown;
  }

  async readDraft(
    lease: ChapterWriteLease,
    chapter: Readonly<ChapterResource>,
    signal: AbortSignal
  ): Promise<ReviewDraft> {
    const store = this.store;
    if (!store.lock.owns(lease)) return { kind: "unsafe" };
    const editor = this.#editor;
    const markdown = await this.#cloud(chapter, signal);
    signal.throwIfAborted();
    if (editor !== this.#editor || !store.lock.owns(lease)) return { kind: "unsafe" };
    if (editor) return editor.work(chapter, markdown);
    const isCurrent = (): boolean => {
      if (!store.lock.owns(lease)) return false;
      const copies = store.read();
      // 独立审核页没有编辑器的启动裁决与内存备份证明，不能擅自忽略或载入本地工作稿。
      return copies.kind === "ready" && !copies.working;
    };
    return isCurrent() ? { kind: "protected", markdown, isCurrent } : { kind: "unsafe" };
  }
}
