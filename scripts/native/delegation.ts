/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按安装、写作机、设备、入口、委托隔离本机凭据，只恢复明确选定的原委托。
 */

import { dirname } from "node:path";
import { z } from "zod";
import { CLI_REQUEST_MS, IsoDateSchema, type CliSessionStatus } from "@narrative-maestro/shared";
import { digest, type Registration } from "./package.ts";
import { requireCurrent } from "./files.ts";
import { identity } from "./scope.ts";
import { transaction, type Index } from "./cache.ts";
import { vault, type Vault } from "./vault.ts";

export const checksum = z.string().regex(/^[0-9a-f]{64}$/u);
const saved = z.strictObject({
  owner: checksum,
  created: z.int().nonnegative(),
  pending: IsoDateSchema.nullable(),
  closing: z.boolean(),
  scope: checksum.optional(),
  until: IsoDateSchema.optional(),
  outstanding: z.uuidv7().optional()
});
export type Saved = z.infer<typeof saved>;
const ownerOf = (registration: Registration) =>
  digest(JSON.stringify([dirname(dirname(registration.path)), registration.entry]));
const slotOf = (owner: string, session: string) => digest("maestro.v2/" + owner + "/" + session);

export class LostSession extends Error {}
export class Delegation {
  readonly registration: Registration;
  readonly id: string;
  private readonly owner: string;
  private readonly storage: Vault;
  constructor(registration: Registration, sessionId: string, storage: Vault = vault) {
    this.registration = registration;
    this.id = z.uuidv7().parse(sessionId);
    this.owner = ownerOf(registration);
    this.storage = storage;
  }
  private record(local: Index): Saved {
    const row = local.get(this.id, saved);
    if (row?.owner !== this.owner || row.closing) throw new LostSession();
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
  prepare(proof: Buffer): void {
    transaction(this.registration, (local) => {
      requireCurrent(this.registration);
      if (local.get(this.id, saved)) throw new LostSession();
      local.put(this.id, {
        owner: this.owner,
        created: Date.now(),
        pending: null,
        closing: false
      } satisfies Saved);
    });
    this.storage.put(slotOf(this.owner, this.id), proof);
    // 正在写入时发生入口切换，不能向写作机发起配对。由登录方的 finally 清理。
    transaction(this.registration, (local) => {
      requireCurrent(this.registration);
      this.record(local);
    });
  }
  paired(pending: string): void {
    transaction(this.registration, (local) => {
      requireCurrent(this.registration);
      const row = this.record(local);
      if (row.pending) throw new LostSession();
      local.put(this.id, { ...row, pending: IsoDateSchema.parse(pending) });
    });
  }
  restore(): Buffer {
    this.current(() => undefined);
    const proof = this.storage.get(slotOf(this.owner, this.id));
    if (!proof) throw new LostSession();
    try {
      this.current(() => undefined);
      return proof;
    } catch (e) {
      proof.fill(0);
      throw e;
    }
  }
  check(status: CliSessionStatus): void {
    this.current((local, row) => {
      if ("state" in status && status.state === "pending") {
        if (
          row.scope ||
          status.pending_until !== row.pending ||
          Date.parse(status.pending_until) <= Date.now()
        )
          throw new LostSession();
        return;
      }
      const { binding } = status;
      const scope = digest(identity(status));
      if (
        binding.session_id !== this.id ||
        binding.mode !== "independent" ||
        binding.assistant !== this.registration.entry.assistant ||
        (row.scope && row.scope !== scope) ||
        Date.parse(status.expires_at) <= Date.now()
      )
        throw new LostSession();
      local.put(this.id, { ...row, scope, until: status.expires_at });
    });
  }
  // 先让并行进程停止接收结果，再移除系统凭据。删除失败时仍保留禁止恢复的标记。
  forget(): void {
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
// 凭据正在创建时由创建者负责回收。创建者已中断的，留到两倍请求期限后重试清理。
export function clearRetired(registration: Registration, all = false, storage: Vault = vault): void {
  const owner = ownerOf(registration);
  const retired = transaction(
    registration,
    (local) => {
      if (!all) requireCurrent(registration);
      const remove: { id: string; owner: string }[] = [];
      const now = Date.now();
      for (const id of local.sessions()) {
        const row = local.get(id, saved);
        if (!row || (all && row.owner !== owner)) continue;
        const creating = !row.pending && now < row.created + 2 * CLI_REQUEST_MS;
        // 独立委托不受前台总时长限制。网页可能延长了截止点，不能凭上次读取的
        // 截止时间清除本机凭据。使用该委托前总是重新查写作机，不信任本机时间。
        if (!all && row.owner === owner && !row.closing && (creating || row.pending)) continue;
        local.put(id, { ...row, closing: true });
        if (!creating) remove.push({ id, owner: row.owner });
      }
      return remove;
    },
    false
  );
  for (const item of retired ?? []) erase(registration, item.id, item.owner, storage);
}
