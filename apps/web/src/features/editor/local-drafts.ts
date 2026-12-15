/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同章独占权下精确变更本地副本，并保留不可识别或写入失败时的原值。
 */

import { createUuidV7, UuidSchema } from "@narrative-maestro/shared";
import { equalOperationJson } from "../../api/operation-utils.ts";
import type { AuthTransitionCheckpointConsumer } from "../auth/cleanup.ts";
import {
  chapterPartitionKey,
  projectPartitionKey,
  type ChapterLock,
  type ProjectPartition
} from "../chapters/chapter-lock.ts";
import type { ChapterWriteLease } from "../chapters/write-access.ts";
import {
  LocalDraftSchema,
  LocalInputSchema,
  emptyLocalDraft,
  type LocalBasis,
  type LocalCopies,
  type LocalDraftRecord,
  type LocalInput
} from "./draft-record.ts";

const PREFIX = "nm:drafts:v2:";

/** 只枚举当前范围的键名。获准访问对应章节后才能通过 store 读取值。 */
export function localChapterIds(
  scope: ProjectPartition,
  keys: Pick<Storage, "length" | "key">
): readonly string[] {
  const prefix = PREFIX + projectPartitionKey(scope) + ":";
  const ids = new Set<string>();
  for (let i = 0; i < keys.length; i++) {
    const key = keys.key(i);
    if (!key?.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    if (id === id.toLowerCase() && UuidSchema.safeParse(id).success) ids.add(id);
  }
  return [...ids];
}

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
type StoragePort = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface LocalFailure {
  readonly kind: "failure";
  readonly reason:
    | "denied"
    | "changed"
    | "corrupt"
    | "foreign"
    | "invalid"
    | "quota"
    | "security"
    | "storage"
    | "serialization"
    | "lock";
}
interface Confirmation {
  readonly kind: "needs_confirmation";
}
export type LocalResult = LocalCopies | LocalFailure;
export type LocalRead = LocalResult | Confirmation;
export interface LocalCheckpoint {
  readonly expected: LocalCopies;
  readonly input: LocalInput;
}

interface Stored {
  readonly kind: "stored";
  readonly raw: string | null;
  readonly record: LocalDraftRecord;
}
interface DraftPlatform {
  readonly storage: () => StoragePort;
  readonly now: () => number;
  readonly stringify: (value: LocalDraftRecord) => string;
}

function failure(reason: LocalFailure["reason"]): LocalFailure {
  return { kind: "failure", reason };
}

function storageFailure(error: unknown): LocalFailure {
  if (error instanceof Error && error.name === "QuotaExceededError") return failure("quota");
  if (error instanceof Error && error.name === "SecurityError") return failure("security");
  return failure("storage");
}

const browser: DraftPlatform = {
  storage: () => window.localStorage,
  now: () => Date.now(),
  stringify: (value) => JSON.stringify(value)
};

function confirmsBasis(sent: LocalBasis, saved: LocalBasis): boolean {
  return (
    saved.chapter_revision === sent.chapter_revision &&
    saved.base_git_ref === sent.base_git_ref &&
    saved.draft_revision === sent.draft_revision + 1
  );
}

type Slot = "working" | "backup" | "both";

export class LocalDraftStore {
  readonly key: string;
  readonly #issued = new WeakMap<LocalCopies, symbol>();
  // 空位置没有可持久化的 generation。每次成功创建工作稿都终止此前发出的空位置证明。
  #emptyWorking = new WeakSet<LocalCopies>();
  #notices = new WeakMap<Confirmation, string>();
  #approved: LocalCopies | undefined;
  #retired = false;

  constructor(
    readonly lock: ChapterLock,
    private readonly platform: DraftPlatform = browser
  ) {
    this.key = PREFIX + chapterPartitionKey(lock.scope);
  }

  /** 由认证管线在最后一次同步备份后调用，销毁本页确认与旧副本引用，不修改持久记录。 */
  clearForAuthTransition(): void {
    this.#retired = true;
    this.#approved = undefined;
    this.#notices = new WeakMap();
  }

  #read(): Stored | LocalFailure {
    if (this.#retired) return failure("denied");
    let raw: string | null;
    try {
      raw = this.platform.storage().getItem(this.key);
    } catch (error) {
      return storageFailure(error);
    }
    const empty = emptyLocalDraft(this.lock.scope);
    if (raw === null) return { kind: "stored", raw, record: empty };
    try {
      const parsed = LocalDraftSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return failure("corrupt");
      const record = parsed.data;
      if (
        record.tenant_id !== empty.tenant_id ||
        record.user_id !== empty.user_id ||
        record.project_id !== empty.project_id ||
        record.chapter_id !== empty.chapter_id
      )
        return failure("foreign");
      return { kind: "stored", raw, record };
    } catch {
      return failure("corrupt");
    }
  }

  #mayUse(record: LocalDraftRecord): boolean {
    return (["working", "backup"] as const).every((slot) => {
      const copy = record[slot];
      return (
        !copy ||
        copy.auth_epoch === this.lock.scope.authEpoch ||
        equalOperationJson(copy, this.#approved?.[slot])
      );
    });
  }

  #issue({ working, backup }: LocalDraftRecord): LocalCopies {
    const copies: LocalCopies = Object.freeze({
      kind: "ready",
      scope: this.lock.scope,
      working: working && Object.freeze(working),
      backup: backup && Object.freeze(backup)
    });
    if (this.lock.period) this.#issued.set(copies, this.lock.period);
    if (!working) this.#emptyWorking.add(copies);
    return copies;
  }

  /** 重新登录只返回确认入口。旧副本不进入调用方状态，也不通过错误消息返回原始字节。 */
  read(): LocalRead {
    if (!this.lock.canRead()) return failure("denied");
    const stored = this.#read();
    if (stored.kind === "failure") return stored;
    if (!this.lock.canRead()) return failure("denied");
    if (stored.raw !== null && !this.#mayUse(stored.record)) {
      const notice = Object.freeze({ kind: "needs_confirmation" } as const);
      this.#notices.set(notice, stored.raw);
      return notice;
    }
    return this.#issue(stored.record);
  }

  confirm(lease: ChapterWriteLease, notice: Confirmation): LocalResult {
    if (!this.lock.owns(lease)) return failure("denied");
    const expected = this.#notices.get(notice);
    this.#notices.delete(notice);
    if (expected === undefined) return failure("denied");
    const stored = this.#read();
    if (stored.kind === "failure") return stored;
    if (stored.raw !== expected) return failure("changed");
    if (!this.lock.owns(lease)) return failure("denied");
    this.#approved = this.#issue(stored.record);
    return this.#approved;
  }

  /** 读取和写入用同一份签发证明。空槽即使重新变空也不能沿用先前的许可。 */
  #matching(expected: LocalCopies, slot: Slot): Stored | LocalFailure {
    if (!this.lock.period || this.#issued.get(expected) !== this.lock.period) return failure("denied");
    const stored = this.#read();
    if (stored.kind === "failure") return stored;
    const { record } = stored;
    if (!this.#mayUse(record)) return failure("denied");
    if (
      (slot !== "backup" &&
        (!equalOperationJson(record.working, expected.working) ||
          (!expected.working && !this.#emptyWorking.has(expected)))) ||
      (slot !== "working" && !equalOperationJson(record.backup, expected.backup))
    )
      return failure("changed");
    return stored;
  }

  verify(lease: ChapterWriteLease, expected: LocalCopies): LocalFailure | null {
    if (!this.lock.owns(lease)) return failure("denied");
    const stored = this.#matching(expected, "working");
    if (!this.lock.owns(lease)) return failure("denied");
    return stored.kind === "failure" ? stored : null;
  }

  /** 在同章独占期内复核目标位置。写另一位置时只保留刚读到的值，不能把旧快照整条写回。 */
  #change(
    lease: ChapterWriteLease,
    expected: LocalCopies,
    slot: Slot,
    edit: (record: LocalDraftRecord) => boolean,
    final = false
  ): LocalResult {
    const owns = () => (final ? this.lock.holdsEditor(lease) : this.lock.owns(lease));
    if (!owns()) return failure("denied");
    const stored = this.#matching(expected, slot);
    if (stored.kind === "failure") return stored;
    const { record } = stored;
    let next: string | null;
    try {
      if (!edit(record) || !LocalDraftSchema.safeParse(record).success) return failure("invalid");
      next = record.working || record.backup ? this.platform.stringify(record) : null;
      if (next !== null && !equalOperationJson(JSON.parse(next), record)) return failure("serialization");
    } catch {
      return failure("serialization");
    }
    try {
      const storage = this.platform.storage();
      if (storage.getItem(this.key) !== stored.raw) return failure("changed");
      if (!owns()) return failure("denied");
      // 先序列化再单次替换。配额失败时不做删除或补写，保留已有两份副本。
      if (next === null) storage.removeItem(this.key);
      else storage.setItem(this.key, next);
      if (storage.getItem(this.key) !== next) return failure("storage");
      if (slot !== "backup" && record.working) this.#emptyWorking = new WeakSet();
    } catch (error) {
      return storageFailure(error);
    }
    return this.#issue(record);
  }

  checkpoint(lease: ChapterWriteLease, checkpoint: LocalCheckpoint): LocalResult {
    return this.#checkpoint(lease, checkpoint, false);
  }

  /** 采用时作者可能选了云端或正式版。只在准确回读之后一次替换，不能留下虚构的中间工作稿。 */
  adoptSaved(lease: ChapterWriteLease, checkpoint: LocalCheckpoint, saved: LocalBasis): LocalResult {
    if (!confirmsBasis(checkpoint.input, saved)) return failure("invalid");
    return this.#checkpoint(lease, checkpoint, false, saved);
  }

  #checkpoint(
    lease: ChapterWriteLease,
    { expected, input }: LocalCheckpoint,
    final: boolean,
    saved?: LocalBasis
  ): LocalResult {
    return this.#change(
      lease,
      expected,
      "working",
      (record) => {
        const parsed = LocalInputSchema.safeParse(input);
        if (!parsed.success) return false;
        const base = {
          ...parsed.data,
          generation: createUuidV7(),
          auth_epoch: this.lock.scope.authEpoch,
          last_local_save_at: this.platform.now()
        };
        record.working = saved
          ? {
              ...base,
              draft_revision: saved.draft_revision,
              sync_status: "synced_to_l2",
              last_synced_at: base.last_local_save_at,
              attempts: 1
            }
          : { ...base, sync_status: "pending_save", attempts: 0 };
        return true;
      },
      final
    );
  }

  /** 绑定原编辑期。认证失效时只允许在释放锁前同步收尾一次，不对外返回旧正文。 */
  exitCheckpoint(
    lease: ChapterWriteLease,
    latest: () => LocalCheckpoint | null
  ): AuthTransitionCheckpointConsumer {
    if (!this.lock.owns(lease) || !this.lock.holdsEditor(lease)) throw new Error("没有本章编辑权。");
    let finished = false;
    return {
      checkpointForAuthTransition: () => {
        if (finished) return;
        finished = true;
        if (!this.lock.holdsEditor(lease)) return;
        try {
          const last = latest();
          if (last && this.#checkpoint(lease, last, true).kind !== "ready")
            throw new Error("退出前的本地备份失败。");
        } finally {
          lease.release();
        }
      }
    };
  }

  /** 只能标记实际发送的那一代。更新了正文的工作稿由下一次同步自行推进。 */
  sync(
    lease: ChapterWriteLease,
    expected: LocalCopies,
    saved: LocalBasis | null,
    adopted?: LocalBasis
  ): LocalResult {
    return this.#change(lease, expected, "working", (record) => {
      const old = record.working;
      if (!old || old.sync_status === "synced_to_l2") return false;
      // 普通回执必须对应原稿。只有明确采用新基线的那次写入才以当时确认的三个值核验回执。
      const sent = adopted ?? old;
      if (saved && !confirmsBasis(sent, saved)) return false;
      const base = {
        ...old,
        generation: createUuidV7(),
        auth_epoch: this.lock.scope.authEpoch,
        attempts: old.attempts + 1
      };
      record.working =
        saved === null
          ? { ...base, sync_status: "sync_failed" }
          : {
              ...base,
              chapter_revision: saved.chapter_revision,
              base_git_ref: saved.base_git_ref,
              draft_revision: saved.draft_revision,
              sync_status: "synced_to_l2",
              last_synced_at: this.platform.now()
            };
      return true;
    });
  }

  /** 调用者须已读回发布版本与清理后的草稿。工作稿转存备份只做一次 setItem。 */
  published(lease: ChapterWriteLease, expected: LocalCopies, result: LocalBasis): LocalResult {
    return this.#change(lease, expected, "both", (record) => {
      const old = record.working;
      if (
        old?.sync_status !== "synced_to_l2" ||
        !result.base_git_ref ||
        result.draft_revision !== old.draft_revision + 1 ||
        result.chapter_revision < old.chapter_revision
      )
        return false;
      record.backup = {
        ...old,
        chapter_revision: result.chapter_revision,
        base_git_ref: result.base_git_ref,
        draft_revision: result.draft_revision,
        generation: createUuidV7(),
        auth_epoch: this.lock.scope.authEpoch,
        sync_status: "committed_to_git",
        last_synced_at: this.platform.now()
      };
      record.working = null;
      return true;
    });
  }

  delete(lease: ChapterWriteLease, expected: LocalCopies, slot: "working" | "backup"): LocalResult {
    return this.#change(lease, expected, slot, (record) => {
      if (!record[slot]) return false;
      record[slot] = null;
      return true;
    });
  }

  #expired(confirmedAt: number): boolean {
    const now = this.platform.now();
    return Number.isSafeInteger(now) && now - confirmedAt > RETENTION_MS;
  }

  /** 只接受已获授权的一章。入口按可读章调用，绝不枚举整个 origin 的账号键。 */
  async collect(signal: AbortSignal): Promise<"kept" | "busy" | "removed" | LocalFailure> {
    const cancelled = (): boolean => signal.aborted;
    if (cancelled()) return "kept";
    const before = this.read();
    if (before.kind === "failure") return before;
    if (before.kind !== "ready" || !before.backup || !this.#expired(before.backup.last_synced_at))
      return "kept";
    let lease: ChapterWriteLease | null;
    try {
      lease = await this.lock.acquire(signal);
    } catch {
      return failure("lock");
    }
    if (!lease) return "busy";
    try {
      if (cancelled() || !this.#expired(before.backup.last_synced_at)) return "kept";
      const current = this.read();
      if (current.kind === "failure") return current;
      if (current.kind !== "ready" || !equalOperationJson(current.backup, before.backup)) return "kept";
      const result = this.delete(lease, current, "backup");
      return result.kind === "ready" ? "removed" : result;
    } finally {
      lease.release();
    }
  }
}
