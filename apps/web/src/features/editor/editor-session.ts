/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：控制单次编辑或只读查看的取锁、重读、本人确认及释放次序。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import { qk } from "../../api/query-keys.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { withQueryReadTimeout, UncommittedQueryError } from "../../api/query-cache.ts";
import { ChapterLockUnavailableError } from "../chapters/chapter-lock.ts";
import { lostChapterAccess } from "../chapters/chapter-request.ts";
import type { ChapterWriting } from "../chapters/chapter-writing.ts";
import { canOpenDraft, canReadDraft } from "../chapters/draft-basis.ts";
import { ChapterDetailContractError } from "../chapters/detail-api.ts";
import { DraftReadMismatchError } from "../chapters/draft-read.ts";
import { readCurrentChapterDetail } from "../chapters/use-chapter-detail.ts";
import { waitForChapterWrite, type ChapterWriteLease } from "../chapters/write-access.ts";
import { createDraftQuery, type DraftQuery } from "./draft-query.ts";
import { DraftSync } from "./draft-sync.ts";
import { editorAccess, verifyEditorAccess } from "./editor-access.ts";
import type { LocalRead } from "./local-drafts.ts";
import { resolveEditorStartup, type EditorRead, type EditorSnapshot } from "./startup.ts";

export type EditorIntent = "edit" | "compare" | "inspect" | "discard";
export type EditorView =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly error: unknown }
  | { readonly kind: "confirm"; readonly notice: Extract<LocalRead, { kind: "needs_confirmation" }> }
  | {
      readonly kind: "reading";
      readonly reason: "busy" | "unavailable" | "compare" | "text" | "corrupt" | "unpublished" | "ineligible";
      readonly read: EditorRead;
      readonly snapshot?: EditorSnapshot;
    }
  | { readonly kind: "editing"; readonly sync: DraftSync; readonly borrowed: boolean };

type Editing = Extract<EditorView, { kind: "editing" }>;

/** 每次点击或接手都是一个新持有期。没有复用上轮请求、快照或释放函数的入口。 */
export class EditorSession {
  readonly #owner = new AbortController();
  #query: DraftQuery | undefined;
  #lease: ChapterWriteLease | null = null;
  #detach: (() => void) | undefined;
  #stopWatching: (() => void) | undefined;
  #view: EditorView = { kind: "loading" };
  #started = false;
  #blocked = false;

  constructor(
    private readonly client: QueryClient,
    private readonly access: ChapterWriting,
    readonly intent: EditorIntent,
    private readonly update: (view: EditorView) => void
  ) {}

  get view(): EditorView {
    return this.#view;
  }
  get signal(): AbortSignal {
    return this.#owner.signal;
  }
  get sync(): DraftSync | null {
    return this.#view.kind === "editing" ? this.#view.sync : null;
  }

  block(value: boolean): void {
    this.#blocked = value;
  }

  #show(view: EditorView): void {
    if (this.signal.aborted) return;
    this.#view = Object.freeze(view);
    this.update(this.#view);
  }

  owns(view: EditorView): boolean {
    return (
      this.#view === view &&
      !this.signal.aborted &&
      this.access.store.lock.canRead() &&
      (view.kind === "reading" || this.#lease?.isCurrent() === true)
    );
  }

  /** 正在同步、处理冲突或版本回执时由对应命令核对读回，不能按中间的旧快照开放新操作。 */
  matches(view: Editing): boolean {
    if (!this.owns(view)) return false;
    const state = view.sync.getSnapshot();
    return (
      state.kind !== "stopped" && this.#query?.current(state.conflict?.current ?? state.snapshot) === true
    );
  }

  /** 在审进度轮询与草稿保存共用同一章。读取期间允许本地输入，写请求仍须通过 matches。 */
  observingReview(view: Editing): boolean {
    const state = view.sync.getSnapshot();
    if (state.kind !== "ready" || state.snapshot.status !== "REVIEWING" || state.conflict || !this.owns(view))
      return false;
    const query = this.client.getQueryState(qk.chapter(this.access.route.chapterId, false));
    return query?.status === "success" && query.fetchStatus === "fetching";
  }

  canInput(view: Editing): boolean {
    const state = view.sync.getSnapshot();
    if (state.kind !== "saving" && (state.kind !== "ready" || !this.observingReview(view)))
      return this.canWrite(view);
    return (
      !this.#blocked && !view.borrowed && this.owns(view) && !!state.edit && view.sync.canInput(state.edit)
    );
  }

  canWrite(view: Editing): boolean {
    if (this.#blocked || view.borrowed || !this.matches(view)) return false;
    const state = view.sync.getSnapshot();
    return (
      (state.kind === "ready" || state.kind === "saving") &&
      !state.conflict &&
      !!state.edit &&
      view.sync.canInput(state.edit)
    );
  }

  async open(chapter: Readonly<ChapterResource>): Promise<void> {
    if (this.#started || this.signal.aborted) return;
    this.#started = true;
    try {
      const current = readCurrentChapterDetail(this.client, this.access.route, false, "command");
      if (current !== chapter || !canReadDraft(chapter)) throw new DraftReadMismatchError();
      const store = this.access.store;
      this.#query = createDraftQuery(
        this.client,
        store.lock.scope,
        () => {
          // 回退结果重读不再借锁，草稿晚于章节返回时也要通知编辑面。借用中的界面由归还时更新。
          const view = this.#view;
          if (view.kind === "editing" && !view.borrowed && this.matches(view)) this.#show({ ...view });
        },
        this.intent === "compare"
      );
      let unavailable = false;
      if (this.intent !== "compare") {
        try {
          const lease = await waitForChapterWrite(store.lock.acquire, this.signal);
          if (this.#owner.signal.aborted) {
            lease?.release();
            return;
          }
          this.#lease = lease;
          lease?.signal.addEventListener(
            "abort",
            () => {
              // 主动释放、命令完成和会话切换各有自己的收尾。浏览器先收回时，不能再等下一次输入。
              if (this.signal.aborted || this.#lease !== lease || this.sync?.signal.aborted) return;
              this.#fail(new DraftReadMismatchError("本章编辑权已中断，最新修改可能未保存。请重新核对。"));
            },
            { once: true }
          );
        } catch (error) {
          if (!(error instanceof ChapterLockUnavailableError)) throw error;
          unavailable = true;
        }
      }
      await this.#load(unavailable);
    } catch (error) {
      this.#fail(error);
    }
  }

  async confirm(view: Extract<EditorView, { kind: "confirm" }>): Promise<void> {
    if (!this.owns(view)) return;
    this.#show({ kind: "loading" });
    try {
      await this.#load(false, view.notice);
    } catch (error) {
      this.#fail(error);
    }
  }

  async #load(
    unavailable: boolean,
    notice?: Extract<LocalRead, { kind: "needs_confirmation" }>
  ): Promise<void> {
    const { store } = this.access;
    const lease = this.#lease;
    const query = this.#query;
    if (!query) throw new DraftReadMismatchError();
    const owner = lease ? AbortSignal.any([this.signal, lease.signal]) : this.signal;
    const read = await withQueryReadTimeout(owner, async (signal) => {
      await verifyEditorAccess(store.lock.scope, signal);
      signal.throwIfAborted();
      if (!store.lock.canRead()) throw new DraftReadMismatchError();
      // 两份详情和草稿之间可能发生真实竞争。只为读取不一致补一轮，从不拼接旧请求的字段。
      try {
        return await query.reread(signal, createQueryOperationContextOwner()(signal).traceId);
      } catch (error) {
        if (!(error instanceof DraftReadMismatchError || error instanceof UncommittedQueryError)) throw error;
        signal.throwIfAborted();
        return query.reread(signal, createQueryOperationContextOwner()(signal).traceId);
      }
    });
    owner.throwIfAborted();
    if (!store.lock.canRead() || !canReadDraft(read.chapter)) throw new DraftReadMismatchError();
    this.#stopWatching ??= this.access.bindEditorView(this.#revoke);
    if (!lease) {
      const reason = this.intent === "compare" ? "compare" : unavailable ? "unavailable" : "busy";
      this.#show({ kind: "reading", reason, read });
      return;
    }
    if (!store.lock.owns(lease)) throw new DraftReadMismatchError();
    if (!canOpenDraft(read.chapter, read.draftEditable)) {
      this.#release();
      this.#show({ kind: "reading", reason: "ineligible", read });
      return;
    }
    const local = notice ? store.confirm(lease, notice) : store.read();
    if (notice && local.kind !== "ready") throw new DraftReadMismatchError("本地副本已变化，请重新检查。");
    const start = resolveEditorStartup({
      ...read,
      identity: store.lock.scope,
      authorised: true,
      exclusive: true,
      local
    });
    if (start.kind === "needs_confirmation" && local.kind === "needs_confirmation") {
      this.#show({ kind: "confirm", notice: local });
      return;
    }
    if ("snapshot" in start && start.snapshot.textIssue) {
      this.#release();
      this.#show({ kind: "reading", reason: "text", read, snapshot: start.snapshot });
      return;
    }
    if (start.kind === "corrupt_local" || ("snapshot" in start && start.snapshot.localIssue === "corrupt")) {
      this.#release();
      this.#show({ kind: "reading", reason: "corrupt", read });
      return;
    }
    if (start.kind === "read_only" && start.reason === "unpublished") {
      this.#release();
      this.#show({ kind: "reading", reason: "unpublished", read });
      return;
    }
    // 本人仅授权核对副本。即使重读时正式版已变短，也不能借此次取锁启动编辑和自动同步。
    if (this.intent === "inspect") {
      if (!("snapshot" in start)) throw new DraftReadMismatchError();
      this.#release();
      this.#show({ kind: "reading", reason: "compare", read, snapshot: start.snapshot });
      return;
    }
    const sync = DraftSync.open(start, store, lease, query);
    if (!sync) throw new DraftReadMismatchError("暂时无法确认这份工作稿是否属于本章的最新版本，编辑已暂停。");
    const attach = editorAccess(
      sync,
      store,
      lease,
      () =>
        this.#view.kind === "editing" && !this.#blocked && !this.#view.borrowed && this.matches(this.#view),
      (borrowed) => {
        if (this.sync === sync && !sync.signal.aborted && !this.signal.aborted)
          this.#show({ kind: "editing", sync, borrowed });
      }
    );
    try {
      const detach = this.access.attach(attach);
      const stop = sync.subscribe(() => {
        const state = sync.getSnapshot();
        if (state.kind !== "stopped" && lostChapterAccess(state.error)) this.#revoke();
      });
      this.#detach = () => {
        stop();
        detach();
      };
    } catch (error) {
      sync.destroy();
      throw error;
    }
    this.#show({ kind: "editing", sync, borrowed: false });
  }

  readonly #revoke = (): void => {
    this.#fail(new ChapterDetailContractError("暂时无法确认能否继续编辑这章，最新修改可能还没保存。"));
  };

  #fail(error: unknown): void {
    if (this.signal.aborted || this.#view.kind === "failed") return;
    this.#stopWatching?.();
    this.#stopWatching = undefined;
    this.#detach?.();
    this.#detach = undefined;
    this.#release();
    this.#query?.release();
    if (lostChapterAccess(error)) this.access.revoke();
    this.#show({ kind: "failed", error });
  }

  #release(): void {
    const lease = this.#lease;
    this.#lease = null;
    lease?.release();
  }

  /** 被动失效只在原持有权内进行最后一次备份，不能延迟认证锁或复活旧窗口。 */
  async isolate(): Promise<void> {
    try {
      await this.sync?.checkpointForAuthTransition();
    } finally {
      this.close();
    }
  }

  close(abandon = false): void {
    if (this.signal.aborted) return;
    this.#owner.abort();
    this.#stopWatching?.();
    this.#stopWatching = undefined;
    this.#detach?.();
    const sync = this.sync;
    if (abandon) this.#release();
    sync?.destroy();
    this.#release();
    this.#query?.release();
    this.#view = { kind: "loading" };
  }
}
