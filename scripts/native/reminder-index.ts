/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用同用户本机短事务去重跨安装的提醒，独立持有进程锁，不保存作品或命令。
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { IsoDateSchema } from "@narrative-maestro/shared";
import { inIndex, protectedFile, type Index } from "./cache.ts";
import { digest, ownerOf, type Registration } from "./package.ts";
import { localPath } from "./files.ts";

const folder = ".maestro-reminders";
const checksum = z.string().regex(/^[a-f0-9]{64}$/u);
const record = z.strictObject({
  owner: checksum,
  root: z.string().transform(localPath),
  until: IsoDateSchema,
  seen: checksum.optional()
});
export type Schedule = z.infer<typeof record> & { id: string };
const ticket = z.strictObject({ key: z.uuid(), expires: z.int() });
const pid = z.int().positive();

// 与委托索引分开。索引不含连接参数、书名或凭据。独占锁仅用于判断同一用户的进程存活，
// 由系统在进程退出时回收，不持有调度数据的写锁，也不按旧进程号发信号。
function tryOwner(home: string) {
  const path = protectedFile(home, folder, "owner", true);
  if (!path) throw new Error("缺少提醒目录");
  const db = new DatabaseSync(path, { defensive: true, allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    return db;
  } catch (e) {
    db.close();
    if (e instanceof Error && "errcode" in e && e.errcode === 5) return;
    throw e;
  }
}
function busy(home: string) {
  const probe = tryOwner(home);
  if (!probe) return true;
  probe.close();
  return false;
}

export class ReminderIndex {
  readonly home: string;
  readonly dir: string;
  private lock: DatabaseSync | undefined;
  constructor(home = homedir()) {
    this.home = home;
    this.dir = join(home, folder);
  }
  private access<T>(run: (local: Index) => T, create = false) {
    const path = protectedFile(this.home, folder, "checks", create);
    return path ? inIndex(path, run) : undefined;
  }
  // 只在分次命令已核实有效授权后登记。多份安装共享一个短时启动凭据。
  arm(row: Registration, session: string, until: string): string | undefined {
    const id = z.uuidv7().parse(session);
    if (row.entry.target?.kind !== "ssh" || Date.parse(IsoDateSchema.parse(until)) <= Date.now()) return;
    return this.access((local) => {
      const prior = local.get(id, record);
      const root = dirname(dirname(row.path)),
        owner = ownerOf(row);
      if (prior && prior.owner !== owner) throw new Error("委托入口已变更");
      if (!prior || Date.parse(prior.until) < Date.parse(until))
        local.put(id, { ...prior, root, owner, until });
      if (busy(this.home)) return;
      const current = local.get("start", ticket);
      if (current && current.expires > Date.now()) return current.key;
      const key = randomUUID();
      local.put("start", { key, expires: Date.now() + 30000 });
      return key;
    }, true);
  }
  take(key: string): boolean {
    if (this.lock) return false;
    let owner: DatabaseSync | undefined;
    try {
      const ok = this.access((local) => {
        const current = local.get("start", ticket);
        if (current?.key !== key || current.expires <= Date.now()) return false;
        local.remove("start");
        if (!local.sessions().length) return false;
        owner = tryOwner(this.home);
        if (!owner) return false;
        local.put("pid", process.pid);
        return true;
      });
      if (!ok) return false;
      this.lock = owner;
      return true;
    } catch (e) {
      owner?.close();
      throw e;
    }
  }
  running(): number | undefined {
    return this.access((local) => (busy(this.home) ? local.get("pid", pid) : undefined));
  }
  list(): Schedule[] {
    return (
      this.access((local) =>
        local.sessions().map((id) => {
          const value = local.get(id, record);
          if (!value) throw new Error("提醒索引已变更");
          return { id, ...value };
        })
      ) ?? []
    );
  }
  // 版本升级不换委托。仅移除原安装且原入口所有的提醒，不接管同用户的调度进程。
  retireInstallation(row: Registration): void {
    const root = dirname(dirname(row.path)),
      owner = ownerOf(row);
    this.access((local) => {
      let removed = false;
      for (const id of local.sessions()) {
        const job = local.get(id, record);
        if (job?.owner === owner && job.root === root) {
          local.remove(id);
          removed = true;
        }
      }
      if (removed && !local.sessions().length) local.remove("start");
    });
  }
  update(job: Schedule, until: string): boolean {
    return (
      this.access((local) => {
        const current = local.get(job.id, record);
        if (current?.owner !== job.owner) throw new Error("委托已结束");
        if (current.until === until) return true;
        // 只有读到的那一版仍然有效时才采用复核值，包括原登录限制的更早截止点。
        if (current.until !== job.until) return false;
        local.put(job.id, { ...current, until });
        return true;
      }) ?? false
    );
  }
  claim(job: Schedule, until: number): boolean {
    const mark = digest(JSON.stringify([job.id, until]));
    return (
      this.access((local) => {
        const current = local.get(job.id, record);
        if (current?.owner !== job.owner || Date.parse(current.until) !== until || current.seen === mark)
          return false;
        local.put(job.id, { ...current, seen: checksum.parse(mark) });
        return true;
      }) ?? false
    );
  }
  // 主动退出清理整份委托。调度进程只能清理自己读到的截止点。
  remove(id: string, owner: string, expectedUntil?: string): void {
    this.access((local) => {
      const current = local.get(id, record);
      if (current?.owner === owner && (expectedUntil === undefined || current.until === expectedUntil))
        local.remove(id);
    });
  }
  private unlock() {
    this.lock?.close();
    this.lock = undefined;
  }
  // 启动决策与最后一次判空用相同的短事务，关闭前并发加入的另一份委托不会遗漏。
  release(onlyIfEmpty = false): boolean {
    if (!this.lock) return true;
    let released = true;
    try {
      released =
        this.access((local) => {
          if (onlyIfEmpty && local.sessions().length) return false;
          local.remove("pid");
          this.unlock();
          return true;
        }) ?? true;
    } finally {
      if (released) this.unlock();
    }
    return released;
  }
}

export function removeReminder(id: string, owner: string) {
  if (process.platform !== "win32") return;
  try {
    new ReminderIndex().remove(id, owner);
  } catch {
    console.error("未能清理本机提醒索引，请在原网页核对授权。");
  }
}
