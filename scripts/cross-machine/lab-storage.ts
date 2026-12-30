/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用本机独占建库和持久事务，分别保护写作机用量、控制端队列和执行端领取记录。
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, type Stats } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { directory, sameFile } from "../native/files.ts";

function privatePath(path: string): Stats {
  const info = lstatSync(path);
  if (process.platform !== "win32" && (info.uid !== process.getuid?.() || info.mode & 0o077))
    throw new Error("实验账本未隔离");
  return info;
}

function storage(base: string, create: boolean, kind: StoreKind): string {
  const folder = join(directory(base), "lab-" + kind);
  privatePath(base);
  // 仅首次本地登记能独占创建目录。丢失数据库、残留半次初始化均须交本机核对。
  if (create) mkdirSync(folder, { mode: 0o700 });
  privatePath(directory(folder));
  const file = join(folder, "usage.sqlite");
  if (create) closeSync(openSync(file, "wx", 0o600));
  return file;
}

function transaction<T>(path: string, identity: Stats, action: (db: DatabaseSync) => T): T {
  if (!sameFile(identity, privatePath(path))) throw new Error("实验账本身份不符");
  const db = new DatabaseSync(path, { allowExtension: false, defensive: true, timeout: 3000 });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=EXTRA; BEGIN IMMEDIATE");
    if (!sameFile(identity, privatePath(path))) throw new Error("实验账本已替换");
    const result = action(db);
    db.exec("COMMIT");
    return result;
  } finally {
    // SQLite 关闭时回滚未提交的事务。绝不持锁等待任务执行、签发或远端确认。
    db.close();
  }
}

type StoreKind = "ledger" | "controller" | "desktop";

function syncFolder(path: string) {
  if (process.platform !== "win32") {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

export function createLabStore(base: string, kind: StoreKind, init: (db: DatabaseSync) => void) {
  const path = storage(base, true, kind);
  transaction(path, privatePath(path), init);
  syncFolder(join(base, "lab-" + kind));
  syncFolder(base);
}

export function openLabStore(base: string, kind: StoreKind) {
  const path = storage(base, false, kind);
  const identity = privatePath(path);
  if (!sameFile(identity, identity)) throw new Error("实验账本身份不符");
  return <T>(action: (db: DatabaseSync) => T) => transaction(path, identity, action);
}
