/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用随原生运行时提供的本地事务保存非正文核对信息，跨进程竞争只允许一次写入。
 */

import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { directory, inspect, sameFile } from "./files.ts";
import type { Registration } from "./package.ts";

// 私有索引只记录委托号、时限和查回所需的摘要。SQL 操作均在本机短事务中完成，
// 网络、系统安全存储和用户输入不占锁。进程在提交后退出时保留已发操作号。
export function protectedFile(
  base: string,
  folder: ".maestro-sessions" | ".maestro-reminders",
  name: "checks" | "owner",
  create: boolean
): string | undefined {
  const root = directory(base);
  const dir = join(root, folder);
  if (!inspect(dir)) {
    if (!create) return;
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if (!inspect(dir)) throw e;
    }
  }
  directory(dir);
  const info = inspect(dir);
  if (!info || (process.platform !== "win32" && (info.uid !== process.getuid?.() || info.mode & 0o077)))
    throw new Error("委托目录未受保护");
  const path = join(dir, name);
  if (!inspect(path)) {
    if (!create) return;
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (e) {
      if (!inspect(path)) throw e;
    }
  }
  for (const ext of ["", "-journal", "-shm", "-wal"]) {
    const file = inspect(path + ext);
    if (!file && ext) continue;
    if (
      !file ||
      !sameFile(file, file) ||
      (process.platform !== "win32" && (file.uid !== process.getuid?.() || file.mode & 0o077))
    )
      throw new Error("委托索引未受保护");
  }
  return path;
}

export class Index {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  get<T>(key: string, schema: z.ZodType<T>): T | undefined {
    const row = this.db.prepare("SELECT value FROM checks WHERE name=?").get(key);
    if (!row) return;
    return schema.parse(JSON.parse(z.string().max(4096).parse(row["value"])));
  }
  put(key: string, value: unknown): void {
    this.db
      .prepare(
        "INSERT INTO checks(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value"
      )
      .run(key, JSON.stringify(value));
  }
  remove(key: string): void {
    this.db.prepare("DELETE FROM checks WHERE name=?").run(key);
  }
  // 用固定前缀和最后一个 UUID 取下一页，不把所有历史回执载入内存。
  pending(owner: string, after: string): string[] {
    const prefix = "pending/" + owner + "/";
    return this.db
      .prepare("SELECT name FROM checks WHERE name>? AND name<? ORDER BY name LIMIT 51")
      .all(prefix + after, prefix + "g")
      .map((row) => z.uuidv7().parse(z.string().parse(row["name"]).slice(prefix.length)));
  }
  sessions(): string[] {
    return this.db
      .prepare("SELECT name FROM checks WHERE length(name)=36")
      .all()
      .map((row) => z.uuidv7().parse(row["name"]));
  }
}

export function transaction<T>(
  registration: Registration,
  run: (local: Index) => T,
  create = true
): T | undefined {
  const path = protectedFile(dirname(dirname(registration.path)), ".maestro-sessions", "checks", create);
  if (!path) return;
  return inIndex(path, run);
}

// 另用一个零业务数据的 SQLite 文件承载进程存活锁。创建方可并行持读锁，
// 崩溃后由系统释放。网络和安全存储等待期间不持有 checks 上的事务。
function creationLock(path: string, probe: boolean) {
  const lock = new DatabaseSync(path, { defensive: true, allowExtension: false });
  try {
    lock.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE");
    lock.exec(
      probe ? "BEGIN EXCLUSIVE" : "PRAGMA busy_timeout=3000; BEGIN; SELECT count(*) FROM sqlite_schema"
    );
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

export function holdCreation(registration: Registration): () => void {
  const path = protectedFile(dirname(dirname(registration.path)), ".maestro-sessions", "owner", true);
  if (!path) throw new Error("缺少委托目录");
  const lock = creationLock(path, false);
  return () => {
    lock.close();
  };
}

// 持有 checks 写锁时探测。新创建方即使此时拿到读锁，也只能在本次清理提交后登记。
export function hasCreator(registration: Registration): boolean {
  // 旧索引可能只有 checks。探测不能为它补建文件或改变卸载前登记的清单。
  const path = protectedFile(dirname(dirname(registration.path)), ".maestro-sessions", "owner", false);
  if (!path) return false;
  try {
    creationLock(path, true).close();
    return false;
  } catch (error) {
    if (error instanceof Error && "errcode" in error && error.errcode === 5) return true;
    throw error;
  }
}

export function inIndex<T>(path: string, run: (local: Index) => T): T {
  const db = new DatabaseSync(path, { defensive: true, allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000; PRAGMA synchronous=EXTRA; BEGIN IMMEDIATE");
    db.exec("CREATE TABLE IF NOT EXISTS checks(name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");
    const result = run(new Index(db));
    db.exec("COMMIT");
    return result;
  } finally {
    // close 会回滚尚未提交的写入，包括同步回调和 COMMIT 抛错。
    db.close();
  }
}
