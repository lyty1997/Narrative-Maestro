/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在原编辑期暂停普通写入，按发起命令时的工作稿和持有权复核读回结果。
 */

import { DraftResourceSchema, type DraftDiscardResponse } from "@narrative-maestro/shared";
import { waitForOperation } from "../../api/operation-utils.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import { DraftReadMismatchError } from "../chapters/draft-read.ts";
import type { LocalBasis } from "./draft-record.ts";
import { confirmsDiscard } from "./discard-api.ts";
import type { VersionRead } from "../versions/refresh-version.ts";
import { verifyPublication, type PublishReceipt, type Publication } from "./publish-refresh.ts";
import type { DraftPorts } from "./draft-transport.ts";
import { resolveEditorStartup, type EditorSnapshot } from "./startup.ts";
import type { SyncBackup } from "./sync-backup.ts";
import type { ActiveDraftState, SavedDraft } from "./sync-state.ts";

export type HoldResult =
  | { kind: "resume" | "complete" | "rejected" }
  | { kind: "failed"; error: unknown }
  | { kind: "conflict"; error: unknown; snapshot: EditorSnapshot };

/** 一个持有对象仅供一次命令使用。其它设备可推进服务端版本，不能把它当作另一把锁。 */
export class DraftHold {
  readonly seen: EditorSnapshot;
  #checked: EditorSnapshot | null = null;
  #publication: { saved: SavedDraft; basis: LocalBasis | null } | undefined;
  constructor(
    state: ActiveDraftState,
    readonly signal: AbortSignal,
    private readonly backup: SyncBackup,
    private readonly ports: DraftPorts,
    readonly active: () => boolean,
    private readonly settle: (result: HoldResult) => void
  ) {
    this.seen = state.conflict?.current ?? state.snapshot;
  }

  /** 即使原来没有工作稿，确认期间出现的第一份稿也属于新的代次。 */
  exact(): boolean {
    const { local } = this.seen;
    return (
      this.active() &&
      local !== null &&
      local === this.backup.copies &&
      !this.backup.store.verify(this.backup.lease, local) &&
      this.active()
    );
  }

  current(snapshot: EditorSnapshot = this.seen): boolean {
    return this.active() && this.ports.current(snapshot) && this.active();
  }

  async reread(owner: AbortSignal, traceId: string): Promise<EditorSnapshot> {
    this.#checked = null;
    const read = await withQueryReadTimeout(owner, (signal) =>
      waitForOperation(this.ports.reread(signal, traceId), signal)
    );
    owner.throwIfAborted();
    if (!this.exact() || !this.seen.local || !DraftResourceSchema.safeParse(read.draft).success)
      throw new DraftReadMismatchError();
    const start = resolveEditorStartup({
      ...read,
      identity: this.seen.scope,
      authorised: true,
      exclusive: true,
      local: this.seen.local
    });
    if (!("snapshot" in start) || !this.current(start.snapshot)) throw new DraftReadMismatchError();
    this.#checked = start.snapshot;
    return start.snapshot;
  }

  /** 配额或本地存储不可用仍允许在线发布，已知换代和失权不能降级。 */
  available(): boolean {
    return this.active() && this.backup.available() && this.active();
  }

  /** 不凭推算的下一版本清稿。本持有期内核实的发布结果仅适用于送出的这次保存。 */
  checkPublication(saved: SavedDraft, receipt: PublishReceipt, read: VersionRead): Publication {
    this.#publication = undefined;
    if (!this.active() || this.seen.draft !== saved.snapshot.draft) throw new DraftReadMismatchError();
    const publication = verifyPublication(saved, receipt, read);
    this.#publication = { saved, basis: publication.basis };
    return publication;
  }

  /** 服务器成功与本机备份分开结算。重放不能认领新副本，失败也不回写旧备份。 */
  published(saved: SavedDraft, basis: LocalBasis | null): boolean {
    if (!this.active() || this.#publication?.saved !== saved || this.#publication.basis !== basis)
      return false;
    this.#publication = undefined;
    const { synced } = saved;
    const committed =
      !!basis &&
      !!synced &&
      this.seen.local === synced &&
      this.exact() &&
      synced.working?.content === saved.edit.content &&
      this.backup.store.published(this.backup.lease, synced, basis).kind === "ready";
    if (this.active()) this.settle({ kind: "complete" });
    return committed;
  }

  resume(): void {
    if (this.active()) this.settle({ kind: "resume" });
  }

  /** 请求已经被拒。允许作者继续编辑，但这轮选择放弃的输入不自动上传。 */
  rejected(): void {
    if (this.active()) this.settle({ kind: "rejected" });
  }

  block(error: unknown, snapshot?: EditorSnapshot): void {
    if (this.active())
      this.settle(snapshot ? { kind: "conflict", error, snapshot } : { kind: "failed", error });
  }

  /** 仅清理已展示的工作稿。发布备份从当前磁盘原样保留，不用确认前的旧备份覆盖。 */
  discard(receipt: Readonly<DraftDiscardResponse>, fresh: EditorSnapshot, undo = false): boolean {
    const local = this.seen.local;
    if (
      !local ||
      this.#checked !== fresh ||
      !confirmsDiscard(this.seen, receipt) ||
      fresh.draft.has_unpublished_draft ||
      fresh.baseline.draft_revision !== receipt.draft_revision ||
      (undo &&
        (fresh.baseline.chapter_revision !== this.seen.baseline.chapter_revision ||
          fresh.baseline.base_git_ref !== this.seen.baseline.base_git_ref ||
          fresh.published !== this.seen.published)) ||
      !this.current(fresh) ||
      !this.exact()
    )
      return false;
    if (local.working && !this.backup.forgetWorking(local)) return false;
    this.settle({ kind: "complete" });
    return true;
  }
}
