/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：卸载前后核对隔离客户端的会话目录、创建锁和空索引，拒绝清理新增或替换的文件。
 */
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { directory, inspect } from "../native/files.ts";
import { guard } from "./lab.ts";

function remember(path: string, folder: boolean) {
  const before = lstatSync(path, { bigint: true });
  const check = () => {
    const now = lstatSync(path, { bigint: true });
    guard(folder ? now.isDirectory() : now.isFile() && now.nlink === 1n);
    guard(now.dev === before.dev && now.ino === before.ino && now.birthtimeNs === before.birthtimeNs);
  };
  check();
  return check;
}

function checkDatabase(path: string, index: boolean, after: boolean) {
  const db = new DatabaseSync(path, { readOnly: true, defensive: true, allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    const schema = db.prepare("SELECT type, name FROM sqlite_schema WHERE sql IS NOT NULL LIMIT 2").all();
    if (!index) guard(schema.length === 0);
    else {
      guard(schema.length === 1 && schema[0]?.["type"] === "table" && schema[0]["name"] === "checks");
      if (after) guard(db.prepare("SELECT count(*) AS n FROM checks").get()?.["n"] === 0);
    }
  } finally {
    db.close();
  }
}

export function captureSessions(root: string, inUse: () => boolean) {
  const folder = join(directory(root), ".maestro-sessions");
  if (!inspect(folder))
    return {
      present: false,
      remove: () => {
        guard(!inspect(folder));
      }
    };

  const sameDirectory = remember(directory(folder), true);
  const index = join(folder, "checks");
  const names = inspect(join(folder, "owner")) ? ["checks", "owner"] : ["checks"];
  const contents = () => {
    sameDirectory();
    guard(isDeepStrictEqual(readdirSync(directory(folder)).sort(), names));
  };
  contents();
  const entries = names.map((name) => {
    const path = join(folder, name);
    return { path, check: remember(path, false) };
  });
  function verify(after: boolean) {
    contents();
    for (const entry of entries) {
      entry.check();
      checkDatabase(entry.path, entry.path === index, after);
    }
    guard(!inUse());
    contents();
    for (const entry of entries) entry.check();
  }
  verify(false);
  return {
    present: true,
    remove() {
      verify(true);
      for (const entry of entries) {
        sameDirectory();
        entry.check();
        unlinkSync(entry.path);
      }
      sameDirectory();
      rmdirSync(directory(folder));
    }
  };
}
