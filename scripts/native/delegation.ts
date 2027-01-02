/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按安装、写作机、设备、入口、委托隔离本机凭据，只恢复明确选定的原委托。
 */

import { z } from "zod";
import { IsoDateSchema, type CliSessionStatus } from "@narrative-maestro/shared";
import { digest, ownerOf, type Registration } from "./package.ts";
import { requireCurrent } from "./files.ts";
import { sharedDevice } from "./shared-device.ts";
import { identity } from "../maestro/scope.ts";
import { transaction, holdCreation, hasCreator, type Index } from "./cache.ts";
import { vault, type Vault } from "./vault.ts";
import { removeReminder } from "./reminder-index.ts";

export const checksum = z.string().regex(/^[0-9a-f]{64}$/u);
const saved = z.strictObject({
  owner: checksum,
  created: z.int(),
  pending: IsoDateSchema.nullable(),
  closing: z.boolean(),
  shared: z.literal(true).optional(),
  requested: checksum.optional(),
  selection: checksum.optional(),
  scope: checksum.optional(),
  until: IsoDateSchema.optional(),
  outstanding: z.uuidv7().optional()
});
export type Saved = z.infer<typeof saved>;

// 安装预览和最后切换共用同一判定。仅展示操作号，不读取凭据、作品或稿件。
export function migrationState(registration: Registration, local: Index) {
  const owner = ownerOf(registration);
  const operations = new Set<string>();
  let sessions = 0;
  for (const id of local.sessions()) {
    const row = local.get(id, saved);
    if (row?.owner !== owner) continue;
    if (!row.closing) sessions++;
    if (row.outstanding) operations.add(row.outstanding);
    let cursor = "";
    for (;;) {
      const page = local.pending(digest(id), cursor);
      for (const operation of page) operations.add(operation);
      if (page.length < 51) break;
      cursor = z.uuidv7().parse(page.at(-1));
    }
  }
  return { sessions, operations: [...operations].sort() };
}
const slotOf = (owner: string, session: string) => digest("maestro.v2/" + owner + "/" + session);

export class LostSession extends Error {}
function candidates(local: Index, owner: string, selection: string) {
  return local.sessions().filter((id) => {
    const row = local.get(id, saved);
    return row?.owner === owner && row.shared && !row.closing && row.selection === selection;
  });
}
// 在发起网络请求前用同一事务固定已选和待核对象。申请意图不能替代授权，
// 已退役且待查回执的记录仍有 scope，也绝不能靠 requested 复活。
export function bookSnapshot(registration: Registration, project?: string) {
  const owner = ownerOf(registration);
  const requested = project === undefined ? undefined : digest(project);
  const generic = digest("project");
  const catalog = digest("catalog");
  requireCurrent(registration);
  return (
    transaction(
      registration,
      (local) => {
        requireCurrent(registration);
        const pending: string[] = [];
        const selected = local.sessions().flatMap((id) => {
          const row = local.get(id, saved);
          if (row?.owner !== owner || !row.shared || row.closing) return [];
          if (row.selection) {
            if (requested ? requested !== row.selection : row.selection === catalog) return [];
            return [{ id, selection: row.selection, scope: row.scope, until: row.until }];
          }
          if (
            row.pending &&
            !row.scope &&
            row.requested &&
            row.requested !== generic &&
            row.requested !== catalog &&
            (!requested || row.requested === requested)
          )
            pending.push(id);
          return [];
        });
        return { selected, pending };
      },
      false
    ) ?? { selected: [], pending: [] }
  );
}
// 汇总要在同一份本机快照中复核。逐本读取之间的换发、撤权或并存不能
// 变成已确认的空清单，也不能让第一本书沿用刚刚被另一进程替掉的授权。
export function checkBooks(
  registration: Registration,
  books: Extract<CliSessionStatus, { scope: "project" }>[],
  project?: string
) {
  const expected = new Map(books.map((book) => [digest(book.project_id), book]));
  if (expected.size !== books.length) throw new LostSession();
  for (const { id, selection, scope, until } of bookSnapshot(registration, project).selected) {
    const book = expected.get(selection);
    if (book?.binding.session_id !== id || scope !== digest(identity(book)) || until !== book.expires_at)
      throw new LostSession();
    expected.delete(selection);
  }
  if (expected.size) throw new LostSession();
}
export function bookCandidates(registration: Registration, scope: string): string[] {
  const owner = ownerOf(registration);
  const selection = digest(scope);
  return (
    transaction(
      registration,
      (local) => {
        requireCurrent(registration);
        return candidates(local, owner, selection);
      },
      false
    ) ?? []
  );
}
export function selectBook(registration: Registration, scope: string): string {
  const matches = bookCandidates(registration, scope);
  if (matches.length !== 1 || !matches[0]) throw new LostSession();
  return matches[0];
}
export class Delegation {
  readonly registration: Registration;
  readonly shared: boolean;
  readonly id: string;
  private readonly owner: string;
  private readonly storage: Vault;
  private releaseCreation: (() => void) | undefined;
  constructor(registration: Registration, sessionId: string, storage: Vault = vault) {
    this.registration = registration;
    this.shared = sharedDevice(registration);
    this.id = z.uuidv7().parse(sessionId);
    this.owner = ownerOf(registration);
    this.storage = storage;
  }
  private record(local: Index): Saved {
    const row = local.get(this.id, saved);
    if (row?.owner !== this.owner || !!row.shared !== this.shared || row.closing) throw new LostSession();
    return row;
  }
  current<T>(run: (local: Index, row: Saved) => T): T {
    const result = transaction(
      this.registration,
      (local) => {
        requireCurrent(this.registration);
        const row = this.record(local);
        if (!row.pending) throw new LostSession();
        return { value: run(local, row) };
      },
      false
    );
    if (!result) throw new LostSession();
    return result.value;
  }
  // 查回原号可以读取已停用的本机索引。派发和确认必须在各自的事务里重新验证
  // 唯一性，避免在复核与结清之间被另一个进程替换委托。
  selected<T>(run: (local: Index, row: Saved) => T): T {
    return this.current((local, row) => {
      if (
        row.shared &&
        row.scope &&
        (!row.selection || candidates(local, this.owner, row.selection).length !== 1)
      )
        throw new LostSession();
      return run(local, row);
    });
  }
  // 调用方拼接待核对操作时仍须使用这一帧对应的委托。
  withStatus<T>(status: CliSessionStatus, run: (local: Index, row: Saved) => T): T {
    return this.selected((local, row) => {
      if (
        "binding" in status
          ? status.binding.session_id !== this.id ||
            row.scope !== digest(identity(status)) ||
            row.until !== status.expires_at
          : row.scope || row.pending !== status.pending_until
      )
        throw new LostSession();
      return run(local, row);
    });
  }
  private release(): void {
    this.releaseCreation?.();
    this.releaseCreation = undefined;
  }
  prepare(proof: Buffer, requested?: string): void {
    if (this.releaseCreation) throw new LostSession();
    this.releaseCreation = holdCreation(this.registration);
    let inserted = false;
    try {
      transaction(this.registration, (local) => {
        requireCurrent(this.registration);
        if (local.get(this.id, saved)) throw new LostSession();
        local.put(this.id, {
          owner: this.owner,
          ...(this.shared && { shared: true as const }),
          ...(requested && { requested: digest(requested) }),
          created: Date.now(),
          pending: null,
          closing: false
        } satisfies Saved);
      });
      inserted = true;
      this.storage.put(slotOf(this.owner, this.id), proof);
      // 正在写入时发生入口切换，不能向写作机发起配对。
      transaction(this.registration, (local) => {
        requireCurrent(this.registration);
        this.record(local);
      });
    } catch (error) {
      if (inserted) this.forget();
      else this.release();
      throw error;
    }
  }
  paired(pending: string): void {
    try {
      transaction(this.registration, (local) => {
        requireCurrent(this.registration);
        const row = this.record(local);
        if (row.pending) throw new LostSession();
        local.put(this.id, { ...row, pending: IsoDateSchema.parse(pending) });
      });
    } finally {
      this.release();
    }
  }
  restore(): Buffer {
    const usable = () => {
      this.current((_local, row) => {
        if (row.shared && row.scope && !row.selection) throw new LostSession();
      });
    };
    usable();
    const proof = this.storage.get(slotOf(this.owner, this.id));
    if (!proof) throw new LostSession();
    try {
      usable();
      return proof;
    } catch (e) {
      proof.fill(0);
      throw e;
    }
  }
  check(status: CliSessionStatus): void {
    this.current((local, row) => {
      if ("state" in status && status.state === "pending") {
        if (row.scope || status.pending_until !== row.pending) throw new LostSession();
        return;
      }
      const { binding } = status;
      const scope = digest(identity(status));
      if (
        binding.session_id !== this.id ||
        binding.mode !== "independent" ||
        (this.shared
          ? !("sharing" in binding)
          : !("assistant" in binding) || binding.assistant !== this.registration.entry.assistant) ||
        (row.scope && row.scope !== scope) ||
        (row.shared && row.scope && !row.selection) ||
        (row.until && Date.parse(status.expires_at) < Date.parse(row.until))
      )
        throw new LostSession();
      const selection = digest(status.scope === "project" ? status.project_id : "catalog");
      if (
        row.requested &&
        row.requested !== selection &&
        !(status.scope === "project" && row.requested === digest("project"))
      )
        throw new LostSession();
      if (row.selection && row.selection !== selection) throw new LostSession();
      local.put(this.id, { ...row, scope, ...(this.shared && { selection }), until: status.expires_at });
    });
  }
  // 写作机拒绝普通访问时先撤下选书索引。未明写入仍归原委托，
  // 不得删除核对线索，也不得让旧的成功响应重新登记该委托。
  retire(observed: Saved): void {
    const eraseNow = this.current((local, row) => {
      // 旧请求被拒时，另一进程可能已经从同一写作机核实了批准或延期。
      if (row.scope !== observed.scope || row.until !== observed.until || row.pending !== observed.pending)
        throw new LostSession();
      if (row.shared && row.scope && (row.outstanding || local.pending(digest(this.id), "").length)) {
        local.put(this.id, { ...row, selection: undefined });
        return false;
      }
      local.put(this.id, { ...row, closing: true });
      return true;
    });
    if (eraseNow) erase(this.registration, this.id, this.owner, this.storage);
  }
  // 先让并行进程停止接收结果，再移除系统凭据。删除失败时仍保留禁止恢复的标记。
  forget(): void {
    this.release();
    const found = transaction(
      this.registration,
      (local) => {
        const row = local.get(this.id, saved);
        if (row?.owner !== this.owner) return false;
        local.put(this.id, { ...row, closing: true });
        return true;
      },
      false
    );
    if (found) erase(this.registration, this.id, this.owner, this.storage);
  }
}

function erase(registration: Registration, id: string, owner: string, storage: Vault): void {
  if (registration.entry.target?.kind === "ssh") removeReminder(id, owner);
  storage.drop(slotOf(owner, id));
  transaction(
    registration,
    (local) => {
      const row = local.get(id, saved);
      if (row?.owner === owner && row.closing) local.remove(id);
    },
    false
  );
}

// 关停一组委托先在同一事务封住全部入口。存储操作可能阻塞或失败，故在锁外执行。
// 只凭创建锁回收中断的登记，不把本机墙钟或写作机的待批截止当作存活信号。
export function clearRetired(registration: Registration, all = false, storage: Vault = vault): void {
  const owner = ownerOf(registration);
  const retired = transaction(
    registration,
    (local) => {
      if (!all) requireCurrent(registration);
      const remove: { id: string; owner: string }[] = [];
      let creating: boolean | undefined;
      for (const id of local.sessions()) {
        const row = local.get(id, saved);
        if (!row || (all && row.owner !== owner)) continue;
        if (!row.pending) creating ??= hasCreator(registration);
        // 独立委托不受前台总时长限制。网页可能延长了截止点，不能凭上次读取的
        // 截止时间清除本机凭据。使用该委托前总是重新查写作机，不信任本机时间。
        if (!all && !row.closing && (row.owner === owner || row.shared) && (row.pending || creating))
          continue;
        local.put(id, { ...row, closing: true });
        if (row.pending || !creating) remove.push({ id, owner: row.owner });
      }
      return remove;
    },
    false
  );
  for (const item of retired ?? []) erase(registration, item.id, item.owner, storage);
}
