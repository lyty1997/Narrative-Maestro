/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在原持有期内顺序检查和更新本机工作副本，仅存储层故障允许降级。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import type { ChapterWriteLease } from "../chapters/write-access.ts";
import type { LocalBasis, LocalCopies } from "./draft-record.ts";
import type { LocalCheckpoint, LocalDraftStore, LocalFailure, LocalResult } from "./local-drafts.ts";
import { sameBasis, type EditorSnapshot } from "./startup.ts";
import type { DraftEdit } from "./sync-state.ts";

function recoverable(reason: LocalFailure["reason"]): boolean {
  return reason === "quota" || reason === "storage" || reason === "security" || reason === "serialization";
}

export class SyncBackup {
  readonly session = createUuidV7();
  copies: LocalCopies | null;
  #recorded: DraftEdit | null = null;

  clear(): void {
    this.copies = null;
    this.#recorded = null;
  }
  failure: LocalFailure["reason"] | null;
  constructor(
    readonly store: LocalDraftStore,
    readonly lease: ChapterWriteLease,
    snapshot: EditorSnapshot
  ) {
    this.copies = snapshot.local;
    this.failure = snapshot.localIssue;
  }

  #receive(result: LocalResult): boolean {
    if (result.kind === "failure") {
      this.failure = result.reason;
      return false;
    }
    this.copies = result;
    this.failure = null;
    return true;
  }

  /** 内容相等也不能代替记录代次和持有期证明。存储读写失败时仍可沿服务端版本链保存。 */
  available(): boolean {
    if (!this.store.lock.owns(this.lease) || !this.store.lock.holdsEditor(this.lease)) return false;
    if (this.copies) {
      const problem = this.store.verify(this.lease, this.copies);
      if (problem) this.failure = problem.reason;
    }
    return this.failure === null || recoverable(this.failure);
  }

  protected(edit: DraftEdit, base: LocalBasis): boolean {
    const current = this.copies?.working;
    return (
      !!this.copies &&
      !!current &&
      current.content === edit.content &&
      sameBasis(current, base) &&
      !this.store.verify(this.lease, this.copies)
    );
  }

  pending(edit: DraftEdit, base: LocalBasis): LocalCheckpoint | null {
    if (!this.copies) return null;
    return {
      expected: this.copies,
      input: { ...base, content: edit.content, draft_session_id: this.session }
    };
  }

  checkpoint(edit: DraftEdit, base: LocalBasis, force = false): LocalCopies | null {
    const checkpoint = this.pending(edit, base);
    if (!checkpoint) return null;
    const working = this.copies?.working;
    if (
      !force &&
      this.#recorded === edit &&
      working?.draft_session_id === this.session &&
      working.sync_status === "pending_save" &&
      this.protected(edit, base)
    )
      return this.copies;
    if (!this.#receive(this.store.checkpoint(this.lease, checkpoint))) return null;
    this.#recorded = edit;
    return this.copies;
  }

  mark(edit: DraftEdit, saved: LocalBasis | null): LocalCopies | null {
    // 仅追踪当前输入成功落盘的原件及其 sync_failed 后继。不能按内容相同认领其它写入。
    if (!this.copies || this.#recorded !== edit) return null;
    if (!this.#receive(this.store.sync(this.lease, this.copies, saved))) return null;
    if (saved) this.#recorded = null;
    return this.copies;
  }

  /** 作者选中的可能是当前正式版。服务端确认前不能用它替换本地稿或改变原来的依据。 */
  adopted(edit: DraftEdit, seen: LocalBasis, saved: LocalBasis): LocalCopies | null {
    const sent = this.pending(edit, seen);
    if (!sent || !this.#receive(this.store.adoptSaved(this.lease, sent, saved))) return null;
    this.#recorded = null;
    return this.copies;
  }

  forgetWorking(expected: LocalCopies): boolean {
    if (this.copies !== expected || !expected.working) return false;
    if (!this.#receive(this.store.delete(this.lease, expected, "working"))) return false;
    this.#recorded = null;
    return true;
  }

  snapshot(snapshot: EditorSnapshot): EditorSnapshot {
    return Object.freeze({ ...snapshot, local: this.copies });
  }
}
