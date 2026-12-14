/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在已认证的章节工作台共享短期独占权与只读草稿来源，分离查看和决定资格。
 */

import type { AuthMeResponse, ChapterResource, DraftResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import { getDefaultAuthEpochCoordinator } from "../../api/browser-auth-epoch-platform.ts";
import { LocalDraftStore } from "../editor/local-drafts.ts";
import { sameBasis } from "../editor/startup.ts";
import type { ReviewAccess, ReviewDraft } from "../reviewer/decision-authority.ts";
import { ChapterLock, chapterPartition, ChapterLockUnavailableError } from "./chapter-lock.ts";
import { lostChapterAccess, observeChapterQueries, observeChapterRequests } from "./chapter-request.ts";
import { draftOrigin } from "./draft-basis.ts";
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
  #revoked: "missing" | "unverified" | null = null;
  readonly revoked = (): "missing" | "unverified" | null => this.#revoked;
  revoke(reason: "missing" | "unverified" = "unverified"): void {
    if (this.#revoked) return;
    this.#revoked = reason;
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

  #stopRequests: (() => void) | undefined;
  #stopEditor: (() => void) | undefined;

  /** 查看历史和独立审核都可能先于编辑器取得原文。监听期覆盖整个工作台。 */
  observeAccess(): () => void {
    this.#watchRequests();
    const stopQueries = observeChapterQueries(this.client, this.route, (reason) => {
      // 编辑期先同步停写并归还锁。单独的元数据格式错误仍由详情页展示原有错误说明。
      if (this.#stopEditor) this.#stopEditor();
      else if (reason !== "invalid_metadata") this.revoke(reason);
    });
    return () => {
      stopQueries();
      this.#stopRequests?.();
      this.#stopRequests = undefined;
    };
  }

  #watchRequests(): void {
    this.#stopRequests?.();
    this.#stopRequests = observeChapterRequests(this.client, this.route.chapterId, (error) => {
      if (lostChapterAccess(error)) {
        if (this.#stopEditor) this.#stopEditor();
        else this.revoke();
      } else if (error instanceof DraftReadMismatchError) this.#stopEditor?.();
    });
  }

  /** 新编辑期已重读并核实权限。换掉旧请求的接收者，防止迟到的失败撤下接手页。 */
  bindEditorView(stop: () => void): () => void {
    this.#stopEditor = stop;
    if (this.#stopRequests) this.#watchRequests();
    return () => {
      // 仅退出编辑没有重新核实访问权。同页尚未结束的读取仍能撤下审核与历史正文。
      if (this.#stopEditor === stop) this.#stopEditor = undefined;
    };
  }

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

  async #cloud(
    chapter: Readonly<ChapterResource>,
    signal: AbortSignal
  ): Promise<Readonly<DraftResource> | null> {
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
    return draft;
  }

  async preview(chapter: Readonly<ChapterResource>, signal: AbortSignal): Promise<string | null> {
    const editor = this.#editor;
    const cloud = (await this.#cloud(chapter, signal))?.draft_content_temp ?? null;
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
    const draft = await this.#cloud(chapter, signal);
    const markdown = draft?.draft_content_temp ?? null;
    signal.throwIfAborted();
    if (editor !== this.#editor || !store.lock.owns(lease)) return { kind: "unsafe" };
    if (editor) return editor.work(chapter, markdown);
    // 独立审核只使用刚读取的云端原文。退出编辑留下的已同步副本必须能与它逐项对应。
    const copies = store.read();
    if (copies.kind !== "ready") return { kind: "unsafe" };
    const { working } = copies;
    if (
      working &&
      (!draft ||
        draftOrigin(chapter, draft) !== "current" ||
        working.sync_status !== "synced_to_l2" ||
        !sameBasis(working, {
          chapter_revision: chapter.revision,
          base_git_ref: chapter.git_ref,
          draft_revision: draft.draft_revision
        }) ||
        working.draft_session_id !== draft.draft_session_id ||
        working.content !== markdown)
    )
      return { kind: "unsafe" };
    // 确认及真正发送前核对同一持有期和工作副本代次，同文的后来副本也不能沿用旧授权。
    const isCurrent = (): boolean => store.verify(lease, copies) === null;
    return isCurrent() ? { kind: "protected", markdown, isCurrent } : { kind: "unsafe" };
  }
}
