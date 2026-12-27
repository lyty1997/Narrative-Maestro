/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以版本目录下的空文件协调 Windows 运行进程与旧版清理。
 */

import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkedBytes, inspect, requireCurrent, sameFile } from "./files.ts";
import { windowsUse, type Registration } from "./package.ts";

// 升级先核实已登记的 Windows 进程是否仍在使用本版，避免靠尝试删除来探测。
// 只借 SQLite 的跨进程读锁和独占锁。空文件不建表、不写入，进程意外退出也会释放。
function lock(row: Registration, exclusive: boolean) {
  const path = join(dirname(row.path), windowsUse);
  const before = inspect(path);
  if (!before || !sameFile(before, before) || before.size !== 0) throw new Error("版本占用文件异常");
  checkedBytes(path, 0);
  if (["-journal", "-wal", "-shm"].some((suffix) => inspect(path + suffix)))
    throw new Error("版本目录存在非预期的占用记录");
  const db = new DatabaseSync(path, { readOnly: !exclusive, defensive: true, allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0");
    db.exec(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN; SELECT count(*) FROM sqlite_schema");
    if (!sameFile(before, inspect(path))) throw new Error("版本占用文件已变更");
    // 登记可能在最初读取后、取得锁前已经切换。此时旧程序不得再开始执行。
    if (!exclusive) requireCurrent(row);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function holdVersion(row: Registration) {
  return lock(row, false);
}

// 安装器已在安装锁内切换或移除登记。此后新读者无法再通过 requireCurrent。
export function versionInUse(row: Registration) {
  try {
    lock(row, true).close();
    return false;
  } catch {
    return true;
  }
}
