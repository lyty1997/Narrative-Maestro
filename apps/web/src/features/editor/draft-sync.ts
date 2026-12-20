/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一章独占编辑期内串行保存、对账未知结果并保全最新修改。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import { ApiError } from "../../api/client.ts";
import { waitForOperation, waitForWriteOperation, WriteDispatch } from "../../api/operation-utils.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import type { AuthTransitionCheckpointConsumer } from "../auth/cleanup.ts";
import type { ChapterWriteLease } from "../chapters/write-access.ts";
import { DraftReadMismatchError } from "../chapters/draft-read.ts";
import { conflictView } from "./draft-conflict.ts";
import { DraftHold, type HoldResult } from "./draft-hold.ts";
import { DraftSchedule } from "./draft-schedule.ts";
import { checkDraftText } from "./draft-text.ts";
import { confirmsDraft, draftWrite, type DraftPorts, type DraftWrite } from "./draft-transport.ts";
import type { LocalDraftStore } from "./local-drafts.ts";
import {
  resolveEditorStartup,
  offersVersionSave,
  matchesEditorRead,
  sameEditorScope,
  type EditorRead,
  type EditorSnapshot,
  type EditorStartup,
  type WritableStartup
} from "./startup.ts";
import { SyncBackup } from "./sync-backup.ts";
import {
  acceptedLocal,
  renewedConflict,
  savedExactly,
  startupConflict,
  type ActiveDraftState,
  type ConflictStart,
  type DraftConflict,
  type DraftEdit,
  type DraftSource,
  type SavedDraft,
  type SyncState
} from "./sync-state.ts";

interface Attempt {
  readonly write: DraftWrite;
  readonly edit: DraftEdit;
  readonly seen: EditorSnapshot;
  readonly conflict: DraftConflict | null;
  // 采纳通过独立命令写入。保留原稿，只有请求和整份重读都吻合才切换编辑代次。
  readonly replacement?: DraftPorts["send"];
}

class Superseded extends Error {}
class MissingDraftRead extends DraftReadMismatchError {}
type SaveResult = SavedDraft | null;
type ResultKind = "accepted" | "conflict" | "unknown" | "failed";
type UnloadTarget = Pick<Window, "addEventListener" | "removeEventListener">;

/** 持锁期与控制器一一对应。收尾后旧回调和旧输入对象均不能交给下一任持有者。 */
export class DraftSync implements AuthTransitionCheckpointConsumer {
  #state: SyncState;
  #held: DraftHold | null = null;
  #leaving = false;
  #flight: Promise<SaveResult> | undefined;
  #due: "idle" | "limit" | null = null;
  #latest: SavedDraft | null = null;
  #uncertain: { attempt: Attempt; mustCompare: boolean } | null = null;
  readonly #schedule = new DraftSchedule(
    () => this.checkpoint(),
    (reason) => {
      this.#auto(reason);
    }
  );
  readonly #listeners = new Set<() => void>();
  readonly #stop = new AbortController();
  readonly #backup: SyncBackup;
  readonly #exit: AuthTransitionCheckpointConsumer;

  static open(
    start: EditorStartup,
    store: LocalDraftStore,
    lease: ChapterWriteLease,
    ports: DraftPorts,
    target: UnloadTarget | undefined = globalThis.window
  ): DraftSync | null {
    if (
      !("snapshot" in start) ||
      start.kind === "read_only" ||
      !sameEditorScope(store.lock.scope, start.snapshot.scope)
    )
      return null;
    const backup = new SyncBackup(store, lease, start.snapshot);
    if (!backup.available() || !ports.current(start.snapshot)) return null;
    return new DraftSync(start, backup, ports, target);
  }

  private constructor(
    start: WritableStartup | ConflictStart,
    backup: SyncBackup,
    private readonly ports: DraftPorts,
    private readonly target: UnloadTarget | undefined
  ) {
    this.#backup = backup;
    this.#state = Object.freeze({
      kind: start.kind === "conflict" ? "conflict" : "ready",
      dirty: start.kind === "restore_local",
      edit: start.kind === "conflict" ? null : Object.freeze({ generation: 0, content: start.content }),
      snapshot: start.snapshot,
      conflict: start.kind === "conflict" ? startupConflict(start) : null,
      error: null,
      localFailure: backup.failure
    });
    this.#exit = backup.store.exitCheckpoint(backup.lease, () => {
      const state = this.#state;
      if (state.kind === "stopped" || !state.edit || !state.dirty) return null;
      // 已冻结的精确冲突副本不换代。若先前备份失败，仍给原持有者一次保全在途输入的机会。
      if (state.conflict && !backup.failure && backup.copies?.working?.content === state.edit.content)
        return null;
      const last = backup.pending(state.edit, state.snapshot.baseline);
      if (!last) throw new Error("本机无法备份最新正文。");
      return last;
    });
    backup.lease.signal.addEventListener("abort", this.#retire, { once: true });
    // 认证清理已在轮换查询前执行末次备份。单独轮换也要立即终止本编辑期，
    // 否则同键核对会绕开为首次写入准备的缓存版本检查。
    const unsubscribe = ports.onSessionRetired?.(() => {
      this.destroy();
    });
    if (unsubscribe) this.#stop.signal.addEventListener("abort", unsubscribe, { once: true });
    this.#watchUnload();
  }

  readonly subscribe = (onChange: () => void): (() => void) => {
    if (this.#state.kind !== "stopped") this.#listeners.add(onChange);
    return () => {
      this.#listeners.delete(onChange);
    };
  };
  readonly getSnapshot = (): SyncState => this.#state;

  /** 弹窗也要观察持有期的结束。失锁后不再向旧界面交付正文。 */
  readonly observeConflict = (listener: () => void): (() => void) => {
    const stop = this.subscribe(listener);
    const { signal } = this.#stop;
    signal.addEventListener("abort", listener, { once: true });
    return () => {
      signal.removeEventListener("abort", listener);
      stop();
    };
  };
  readonly conflictState = (): ActiveDraftState | null =>
    !this.#leaving && !this.#held && this.#active() && this.#state.kind === "conflict" ? this.#state : null;

  #active(): boolean {
    const { store, lease } = this.#backup;
    return !this.#stop.signal.aborted && store.lock.holdsEditor(lease) && store.lock.owns(lease);
  }

  #notify(changes: Partial<ActiveDraftState>): void {
    if (!this.#active() || this.#state.kind === "stopped") return;
    const state = { ...this.#state, ...changes };
    this.#state = Object.freeze({
      ...state,
      localFailure: this.#backup.failure,
      snapshot: this.#backup.snapshot(state.snapshot)
    });
    this.#watchUnload();
    for (const cb of this.#listeners) cb();
  }

  #watchUnload(): void {
    this.target?.removeEventListener("beforeunload", this.#beforeUnload);
    const state = this.#state;
    if (state.kind !== "stopped" && (this.#held || state.dirty || state.kind !== "ready"))
      this.target?.addEventListener("beforeunload", this.#beforeUnload);
  }

  readonly #beforeUnload = (event: BeforeUnloadEvent): void => {
    const state = this.#state;
    if (!this.#active() || state.kind === "stopped") return;
    if (this.#held) {
      event.preventDefault();
      return;
    }
    // 浏览器可直接终止页面。这里只同步尝试本机备份，云端仍走同一条单飞链。
    if (state.dirty) {
      if (this.#flight) this.checkpoint();
      this.#auto();
    }
    if (!this.isProtected() || state.kind !== "ready") event.preventDefault();
  };

  #writable(): ActiveDraftState | null {
    const state = this.#state;
    return !this.#leaving &&
      !this.#held &&
      this.#active() &&
      (state.kind === "ready" || state.kind === "saving") &&
      !state.conflict
      ? state
      : null;
  }

  canInput(edit: DraftEdit): boolean {
    return this.#writable()?.edit === edit;
  }

  change(content: string): boolean {
    const state = this.#writable();
    if (!state?.edit || checkDraftText(content) !== null) return false;
    if (state.edit.content === content) return true;
    this.#latest = null;
    if (this.#due === "idle") this.#due = null;
    this.#schedule.changed();
    this.#notify({ dirty: true, edit: Object.freeze({ generation: state.edit.generation + 1, content }) });
    return true;
  }

  /** 离开只要求保住未同步输入。未决请求不因此成为成功，也不给其它命令授权。 */
  recoverable(): boolean {
    const state = this.#state;
    if (state.kind === "stopped" || !this.#active()) return false;
    return !state.dirty || (!!state.edit && this.#backup.protected(state.edit, state.snapshot.baseline));
  }

  preserve(): boolean {
    if (this.recoverable()) return true;
    const state = this.#state;
    if (state.kind === "stopped" || !state.edit || this.#held || !this.#active() || !this.#backup.available())
      return false;
    // 云端结果不明时，只尝试按输入的原依据备份。已冻结的冲突或在途采用不得改写工作稿。
    if (state.conflict) return false;
    this.#backup.checkpoint(state.edit, state.snapshot.baseline);
    this.#notify({});
    return this.recoverable();
  }

  /** 外部进展使原依据过期。只保全一次，失败后仍可复制或显式重试，不再按旧依据定时写入。 */
  preserveAfterChange(seen: ActiveDraftState): boolean {
    if (
      seen !== this.#state ||
      seen.kind !== "ready" ||
      !this.#writable() ||
      this.ports.current(seen.snapshot)
    )
      return false;
    if (this.preserve()) return true;
    this.#fail(new DraftReadMismatchError());
    return false;
  }

  /** 主动退出尚未触发认证切换。停止新输入和自动任务，取消后恢复计时器剩余时间。 */
  pauseForLogout(): (() => void) | null {
    if (!this.#active() || this.#leaving) return null;
    this.#leaving = true;
    const restore = this.#schedule.pause();
    let pending = true;
    return () => {
      if (!pending) return;
      pending = false;
      this.#leaving = false;
      if (this.#writable()?.dirty) {
        restore();
        if (this.#due && !this.#flight) this.#auto();
      }
    };
  }

  /** 在真实动作发生时重新核实。上一次成功、备份槽、请求已发出或正在对账均不保证最新修改。 */
  isProtected(): boolean {
    const state = this.#state;
    if (
      this.#leaving ||
      this.#held ||
      !this.#active() ||
      state.kind !== "ready" ||
      !state.edit ||
      !this.#backup.available() ||
      !this.ports.current(state.snapshot)
    )
      return false;
    if (state.dirty) return this.#backup.protected(state.edit, state.snapshot.baseline);
    const { draft, published } = state.snapshot;
    return state.edit.content === (draft.draft_content_temp ?? published ?? "");
  }

  /** 确认窗口不暂停正常保存，但必须始终绑定同一份可写输入。 */
  canPublish(edit: DraftEdit): boolean {
    const state = this.#writable();
    return state?.edit === edit && state.snapshot.textIssue === null && offersVersionSave(state.snapshot);
  }

  get signal(): AbortSignal {
    return this.#stop.signal;
  }

  current(saved: SavedDraft): boolean {
    const state = this.#state;
    return (
      !this.#held &&
      this.#latest === saved &&
      state.kind === "ready" &&
      state.edit === saved.edit &&
      !state.dirty &&
      this.#active() &&
      this.#backup.available() &&
      this.ports.current(saved.snapshot)
    );
  }

  /** 同步保留作者眼前这一代，暂停普通输入、定时器及其它显式操作。 */
  hold(state: ActiveDraftState): DraftHold | null {
    if (
      state !== this.#state ||
      this.#leaving ||
      this.#flight ||
      this.#held ||
      !this.#active() ||
      (state.kind !== "ready" && state.kind !== "conflict")
    )
      return null;
    const seen = state.conflict?.current ?? state.snapshot;
    if (seen.textIssue !== null || !this.ports.current(seen) || !this.#backup.available()) return null;
    const restore = this.#schedule.pause();
    const done = (result: HoldResult): void => {
      if (!hold.active()) return;
      this.#held = null;
      if (result.kind === "complete") {
        this.#retire();
        this.#backup.lease.release();
      } else if (result.kind === "failed") this.#fail(result.error);
      else if (result.kind === "conflict")
        this.#compare(state.conflict, state.snapshot, result.snapshot, result.error);
      else {
        if (result.kind === "resume") restore();
        this.#notify({});
      }
    };
    const hold: DraftHold = new DraftHold(
      state,
      this.#stop.signal,
      this.#backup,
      this.ports,
      () => this.#held === hold && this.#state === state && this.#active(),
      done
    );
    this.#held = hold;
    this.#watchUnload();
    return hold;
  }

  /** 允许 UI 在主动离开前重试本机备份。成功只说明这一步已完成。 */
  checkpoint(): boolean {
    const state = this.#writable();
    if (!state?.edit || !state.dirty) return false;
    const local = this.#backup.checkpoint(state.edit, state.snapshot.baseline);
    if (!this.#backup.available()) {
      this.#fail(new DraftReadMismatchError());
      return false;
    }
    this.#notify({});
    return local !== null;
  }

  #auto(reason: "idle" | "limit" = "limit"): void {
    const state = this.#writable();
    if (!state?.edit || !state.dirty) return;
    if (this.#flight) {
      if (this.#due !== "limit") this.#due = reason;
      return;
    }
    void this.#start(state.edit, state.snapshot, null, false);
  }

  /** 显式确认绑定到看到的输入代次。空稿和未修改的原文也要取得这次真实保存的回执。 */
  async force(edit: DraftEdit): Promise<SaveResult> {
    if (this.#writable()?.edit !== edit) return null;
    const pending = this.#flight;
    if (pending) {
      const saved = await pending;
      if (this.#writable()?.edit !== edit) return null;
      if (saved?.edit === edit && this.current(saved)) return saved;
      if (this.#flight) return this.force(edit);
    }
    const state = this.#writable();
    if (state?.edit !== edit) return null;
    return this.#start(edit, state.snapshot, null, true);
  }

  /** 采纳走选段命令，恢复已有原稿走普通保存。都不更换章节依据，且重读前保留当前稿。 */
  async replaceSynced(
    state: ActiveDraftState,
    content: string,
    send: DraftPorts["send"] = this.ports.send
  ): Promise<SaveResult> {
    if (
      state !== this.#writable() ||
      this.#flight ||
      state.kind !== "ready" ||
      state.dirty ||
      !state.edit ||
      !this.isProtected() ||
      checkDraftText(content) !== null
    )
      return null;
    const edit = Object.freeze({ generation: state.edit.generation + 1, content });
    return this.#start(edit, state.snapshot, null, true, send);
  }

  /** 不接收外部拼接的正文、版本号或采用开关。只使用眼前这份冲突中的明确选择。 */
  async adopt(conflict: DraftConflict, source: DraftSource): Promise<SaveResult> {
    const state = this.conflictState();
    if (!state || this.#flight || state.conflict !== conflict) return null;
    const view = conflictView(conflict);
    if (view?.readOnly !== null) return null;
    const content = view.copies.find((copy) => copy.source === source)?.content;
    if (content === undefined) return null;
    const edit = Object.freeze({ generation: (state.edit?.generation ?? 0) + 1, content });
    return this.#start(edit, conflict.current, conflict, true);
  }

  /** 明确放弃的是已展示的工作稿。重读时有竞争就重新比较，不改云端，也不改本机。 */
  async acceptServer(conflict: DraftConflict): Promise<boolean> {
    if (this.#flight || this.conflictState()?.conflict !== conflict || !conflictView(conflict)?.canAccept)
      return false;
    const expected = conflict.current.local;
    if (!expected) return false;
    this.#notify({ kind: "checking", error: null });
    try {
      if (!this.#backup.available()) throw new DraftReadMismatchError();
      const { snapshot, read } = await this.#read(createUuidV7());
      if (!this.#active()) return false;
      if (!this.ports.current(conflict.current) || !matchesEditorRead(conflict.current, read)) {
        this.#notify({
          kind: "conflict",
          conflict: renewedConflict(conflict, snapshot)
        });
        return false;
      }
      if (!this.#backup.forgetWorking(expected)) throw new DraftReadMismatchError();
      const next = this.#resolve(read);
      if (next.kind === "conflict") {
        this.#notify({
          kind: "conflict",
          snapshot: next.snapshot,
          conflict: acceptedLocal(conflict, next),
          edit: null,
          dirty: false,
          error: null
        });
      } else if (next.kind === "load_l2" || next.kind === "load_l3" || next.kind === "blank") {
        this.#notify({
          kind: "ready",
          snapshot: next.snapshot,
          conflict: null,
          edit: Object.freeze({ generation: 0, content: next.content }),
          dirty: false,
          error: null
        });
      } else {
        this.#fail(new DraftReadMismatchError());
        return false;
      }
      return true;
    } catch (error) {
      if (this.#active()) this.#notify({ kind: "conflict", conflict: Object.freeze({ ...conflict }), error });
      return false;
    }
  }

  #start(
    edit: DraftEdit,
    seen: EditorSnapshot,
    conflict: DraftConflict | null,
    force: boolean,
    replacement?: DraftPorts["send"]
  ): Promise<SaveResult> {
    this.#schedule.clear();
    this.#due = null;
    this.#latest = null;
    // 保存冲突选择时保留旧依据和本机原件。先复核旧工作稿，成功重读后再替换它。
    const stale = !this.ports.current(seen);
    if (!replacement && !conflict && (!stale || (this.#state.kind !== "stopped" && this.#state.dirty)))
      this.#backup.checkpoint(edit, seen.baseline, force);
    if (!this.#backup.available()) {
      const error = new DraftReadMismatchError();
      if (conflict) this.#notify({ kind: "conflict", conflict: Object.freeze({ ...conflict }), error });
      else this.#fail(error);
      return Promise.resolve(null);
    }
    const write = draftWrite(seen, edit.content, this.#backup.session, conflict ? "adopt" : "save");
    const attempt: Attempt = { edit, seen, write, conflict, ...(replacement ? { replacement } : {}) };
    const flight = Promise.resolve()
      .then(() => this.#perform(attempt, stale))
      .catch((error: unknown) => {
        // 补读失败也会清掉后续定时器，先按原依据保全等待期间的新输入。
        if (this.#active() && this.#state.kind === "saving" && this.#state.dirty) this.#freeze(attempt);
        this.#fail(error);
        return null;
      })
      .finally(() => {
        if (this.#flight !== flight) return;
        this.#flight = undefined;
        if (this.#due) this.#auto();
      });
    this.#flight = flight;
    this.#notify({ kind: replacement ? "checking" : "saving", error: null });
    return flight;
  }

  #assertSend(attempt: Attempt): void {
    const state = this.#state;
    if (
      !this.#active() ||
      state.kind !== (attempt.replacement ? "checking" : "saving") ||
      !this.#backup.available()
    )
      throw new DraftReadMismatchError();
    // 令牌预取、CSRF 重新准备以及真实出站之间都可能产生了新输入。尚未发送的旧内容直接作废。
    if (!attempt.conflict && (this.#leaving || (!attempt.replacement && state.edit !== attempt.edit)))
      throw new Superseded();
    if (!this.ports.current(attempt.seen)) throw new MissingDraftRead();
  }

  async #perform(attempt: Attempt, recheck: boolean): Promise<SaveResult> {
    if (!this.#active()) return null;
    if (recheck) {
      // 后台 GET 也会短暂撤销写入资格。仅未发送的普通保存可补读一次，冲突选择须重新确认。
      if (attempt.conflict || attempt.replacement)
        return this.#settle(attempt, "conflict", new DraftReadMismatchError());
      const { snapshot, read } = await this.#read(attempt.write.traceId);
      if (!this.#active()) return null;
      if (!matchesEditorRead(attempt.seen, read)) {
        this.#freeze(attempt);
        this.#conflict(attempt, snapshot, new DraftReadMismatchError());
        return null;
      }
      // 未修改的强制同步在确认原依据之前不能创建或覆盖工作稿。
      const state = this.#writable();
      if (state?.edit === attempt.edit && !state.dirty)
        this.#backup.checkpoint(attempt.edit, attempt.seen.baseline);
    }
    const dispatch = new WriteDispatch();
    try {
      const receipt = await waitForWriteOperation(
        (signal, guard) => (attempt.replacement ?? this.ports.send)(attempt.write, signal, guard),
        this.#stop.signal,
        () => {
          this.#assertSend(attempt);
        },
        dispatch
      );
      if (!this.#active()) return null;
      if (!confirmsDraft(attempt.write, receipt)) throw new Error("草稿保存回执与原请求不符。");
    } catch (error) {
      if (!this.#active()) return null;
      if (error instanceof Superseded) {
        // 主动退出取消后，恢复已到期、但仍未出站的保存。更新的输入有自己的计时器。
        if (this.#leaving && this.#state.kind === "saving" && this.#state.edit === attempt.edit)
          this.#due = "limit";
        this.#notify({ kind: "ready" });
        return null;
      }
      if (error instanceof MissingDraftRead && !dispatch.mayHaveWritten) {
        if (!recheck) return this.#perform(attempt, true);
        this.#fail(error);
        return null;
      }
      const status = error instanceof ApiError ? error.httpStatus : undefined;
      if (status === 401 || status === 403 || status === 404) {
        this.#fail(error);
        return null;
      }
      const type =
        status === 409 || error instanceof DraftReadMismatchError
          ? "conflict"
          : status !== undefined && status >= 400 && status < 500 && status !== 408
            ? "failed"
            : "unknown";
      return this.#settle(attempt, type, error);
    }
    return this.#settle(attempt, "accepted", null);
  }

  async #read(traceId: string): Promise<{ snapshot: EditorSnapshot; read: EditorRead }> {
    const read = await withQueryReadTimeout(this.#stop.signal, (signal) =>
      waitForOperation(this.ports.reread(signal, traceId), signal)
    );
    if (!this.#active() || !this.#backup.available()) throw new DraftReadMismatchError();
    const start = this.#resolve(read);
    if (!("snapshot" in start) || !this.ports.current(start.snapshot)) throw new DraftReadMismatchError();
    return { snapshot: start.snapshot, read };
  }

  #resolve(read: EditorRead): EditorStartup {
    const local = this.#backup.copies ?? {
      kind: "failure" as const,
      reason: this.#backup.failure ?? ("storage" as const)
    };
    return resolveEditorStartup({
      ...read,
      local,
      identity: this.#backup.store.lock.scope,
      authorised: true,
      exclusive: true
    });
  }

  #freeze(attempt: Attempt): void {
    this.#schedule.clear();
    this.#due = null;
    const state = this.#state;
    if (state.kind === "stopped" || !state.edit || attempt.conflict || attempt.replacement) return;
    if (state.edit !== attempt.edit) this.#backup.checkpoint(state.edit, state.snapshot.baseline);
    else this.#backup.mark(attempt.edit, null);
  }

  #conflict(attempt: Attempt, current: EditorSnapshot, error: unknown): void {
    this.#compare(attempt.conflict, attempt.seen, current, error);
  }

  #compare(
    previous: DraftConflict | null,
    seen: EditorSnapshot,
    current: EditorSnapshot,
    error: unknown
  ): void {
    const state = this.#state;
    if (state.kind === "stopped") return;
    const original = previous?.original ?? seen;
    const work = previous
      ? previous.work
      : state.edit && (state.dirty || this.#backup.copies?.working)
        ? Object.freeze({ basis: original.baseline, content: state.edit.content })
        : null;
    const conflict = previous
      ? renewedConflict(previous, current)
      : Object.freeze({
          reason: "competition" as const,
          original,
          current,
          work,
          previous: Object.freeze([])
        });
    this.#uncertain = null;
    this.#notify({ kind: "conflict", conflict, error });
  }

  async #settle(attempt: Attempt, result: ResultKind, error: unknown): Promise<SaveResult> {
    if (result !== "accepted") {
      this.#freeze(attempt);
      this.#notify({ kind: "checking", error });
    }
    let fresh: EditorSnapshot;
    let unchanged: boolean;
    try {
      const resultRead = await this.#read(attempt.write.traceId);
      fresh = resultRead.snapshot;
      unchanged = matchesEditorRead(attempt.seen, resultRead.read);
    } catch (cause) {
      if (!this.#active()) return null;
      if (result === "accepted") this.#freeze(attempt);
      this.#pause(attempt, result === "failed" ? "failed" : "unknown", error ?? cause, result === "conflict");
      return null;
    }
    if (!this.#active()) return null;
    // 候选被明确拒绝且原稿仍有效时，保留可编辑的原文。结果未定时只允许重新核实。
    if (attempt.replacement && (result === "failed" || result === "conflict") && unchanged) {
      this.#notify({ kind: "ready", snapshot: fresh, error: null });
      return null;
    }
    if (result === "failed" || result === "unknown") {
      this.#pause(attempt, result, error);
      return null;
    }
    if (result === "conflict" || !savedExactly(attempt.write, attempt.seen, fresh)) {
      if (result === "accepted") this.#freeze(attempt);
      this.#conflict(attempt, fresh, error);
      return null;
    }
    return this.#commit(attempt, fresh);
  }

  #commit(attempt: Attempt, fresh: EditorSnapshot): SaveResult {
    const state = this.#state;
    if (state.kind === "stopped") return null;
    this.#uncertain = null;
    if (!attempt.replacement && !attempt.conflict && state.edit !== attempt.edit) {
      // 在途输入只能保持 pending，绝不能把旧回执套在新正文上。用已确认的基线保全最新一代。
      if (state.edit) this.#backup.checkpoint(state.edit, fresh.baseline);
      if (state.kind === "checking") this.#schedule.changed();
      this.#notify({ kind: "ready", snapshot: fresh, dirty: true, error: null, conflict: null });
      return null;
    }
    const synced =
      attempt.conflict || attempt.replacement
        ? this.#backup.adopted(attempt.edit, attempt.seen.baseline, fresh.baseline)
        : this.#backup.mark(attempt.edit, fresh.baseline);
    const snapshot = this.#backup.snapshot(fresh);
    const saved = Object.freeze({ edit: attempt.edit, snapshot, write: attempt.write, synced });
    this.#latest = saved;
    this.#notify({ kind: "ready", dirty: false, edit: attempt.edit, snapshot, conflict: null, error: null });
    return this.current(saved) ? saved : null;
  }

  #pause(attempt: Attempt, kind: "unknown" | "failed", error: unknown, mustCompare = false): void {
    // 409 已明确拒绝。以后哪怕读回同一会话的相同正文，也可能只是更早的请求延迟提交。
    this.#uncertain = kind === "unknown" ? { attempt, mustCompare } : null;
    this.#notify({ kind, error });
  }

  #fail(error: unknown): void {
    this.#schedule.clear();
    this.#due = null;
    this.#notify({ kind: "failed", error });
  }

  /** 结果未知只接受新读取。没见到本次会话、全文、版本都匹配的结果时，交作者比较，不重试 PATCH。 */
  async check(): Promise<void> {
    if (
      !this.#uncertain ||
      this.#leaving ||
      !this.#active() ||
      this.#flight ||
      this.#state.kind !== "unknown"
    )
      return;
    const { attempt, mustCompare } = this.#uncertain;
    this.#notify({ kind: "checking" });
    try {
      const { snapshot: fresh } = await this.#read(createUuidV7());
      if (!this.#active()) return;
      if (!mustCompare && savedExactly(attempt.write, attempt.seen, fresh)) this.#commit(attempt, fresh);
      else this.#conflict(attempt, fresh, null);
    } catch (error) {
      if (this.#active()) this.#pause(attempt, "unknown", error, mustCompare);
    }
  }

  #halt(): void {
    this.#schedule.clear();
    this.#due = null;
    this.target?.removeEventListener("beforeunload", this.#beforeUnload);
    this.#stop.abort();
  }

  readonly #retire = (): void => {
    const state = this.#state;
    if (state.kind === "stopped") return;
    this.#halt();
    this.#state = Object.freeze({
      kind: "stopped",
      uncertain: state.kind === "saving" || state.kind === "checking" || state.kind === "unknown"
    });
    this.#flight = undefined;
    this.#latest = null;
    this.#uncertain = null;
    this.#held = null;
    this.#backup.clear();
    this.#listeners.clear();
    this.#backup.lease.signal.removeEventListener("abort", this.#retire);
  };

  checkpointForAuthTransition(): void | Promise<void> {
    if (this.#state.kind === "stopped") return;
    // 认证已在切换中。仅原编辑者最后同步备份一次，禁止等待网络或用新身份补发。
    this.#halt();
    try {
      return this.#exit.checkpointForAuthTransition();
    } finally {
      this.#retire();
    }
  }

  /** 交接前保全尚未到期的输入。失锁或被动切换时只有对应清理管线可写。 */
  destroy(): void {
    const state = this.#state;
    if (state.kind === "stopped") return;
    const canFinish = this.#active();
    this.#halt();
    try {
      if (
        canFinish &&
        state.dirty &&
        state.edit &&
        !state.conflict &&
        // 显式命令可能先于编辑器卸载并停写。末次备份仍由原持有者按原始依据完成。
        (state.kind === "ready" || state.kind === "saving" || state.kind === "failed") &&
        !this.#backup.protected(state.edit, state.snapshot.baseline)
      )
        this.#backup.checkpoint(state.edit, state.snapshot.baseline);
    } finally {
      this.#retire();
      this.#backup.lease.release();
    }
  }
}
