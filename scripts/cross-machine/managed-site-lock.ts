/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用本机核准时预置的独立空文件锁住受管服务的整个生命周期。
 */
import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { directory, inspect, sameFile } from "../native/files.ts";
import { guard } from "./lab.ts";

export function privateDirectory(path: string): Stats {
  guard(directory(path) === path);
  const info = lstatSync(path);
  guard(info.isDirectory());
  if (process.platform !== "win32") guard(info.uid === process.geteuid?.() && !(info.mode & 0o7077));
  return info;
}

// 不创建或修复任何登记。锁与业务账本分开，持有期间不阻塞预扣、心跳和停用。
// 不用另一个 fd 读锁文件，避免同进程 close 解除 SQLite 在 POSIX 上的记录锁。
export async function withSiteLock<T>(base: string, run: (check: () => void) => Promise<T>): Promise<T> {
  const root = privateDirectory(base);
  const path = join(base, "service.lock");
  const lock = lstatSync(path);
  function same() {
    const folder = privateDirectory(base);
    guard(root.dev === folder.dev && root.ino === folder.ino);
    const file = lstatSync(path);
    guard(sameFile(lock, file) && file.size === 0);
    if (process.platform !== "win32") guard(file.uid === root.uid && (file.mode & 0o7777) === 0o600);
    for (const suffix of ["-journal", "-wal", "-shm"]) guard(!inspect(path + suffix));
  }
  same();
  const db = new DatabaseSync(path, { allowExtension: false, defensive: true, timeout: 0 });
  try {
    // 对空库 BEGIN EXCLUSIVE 也可能创建回滚日志。这里不执行任何业务写入，
    // 仅用内存日志取得文件锁，不让本次锁自身制造出未清理的上轮证据。
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    function check() {
      guard(db.isTransaction);
      same();
    }
    check();
    const result = await run(check);
    check();
    return result;
  } finally {
    db.close();
  }
}
