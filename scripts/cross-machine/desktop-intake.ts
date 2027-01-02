/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在预扣和领取后，把 168 受限收件目录的同轮双包独占复制到受管目录。
 */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeSync,
  type Stats
} from "node:fs";
import { join } from "node:path";
import { directory, inspect, sameFile } from "../native/files.ts";
import { packageFor } from "../native/package.ts";
import { builds, guard, owner } from "./lab.ts";

const win = packageFor("win32");
const names = ["manifest.json", win.setup, ...win.files];
const fileLimit = 512 * 1024 * 1024;
const pairLimit = 4 * fileLimit;

// 只允许本机固定服务提供归属检查，不能从收件文件或任务请求指定。
export interface DesktopTransfer {
  owners(inbox: string): unknown;
}

export function packageTotal(prior: number, name: string, size: number) {
  guard(names.includes(name) && Number.isSafeInteger(size) && size >= 0);
  guard(size <= (name === "manifest.json" ? 64 * 1024 : fileLimit));
  guard(Number.isSafeInteger(prior) && prior >= 0 && size <= pairLimit - prior);
  return prior + size;
}

function unchanged(info: Stats, current: Stats | undefined) {
  guard(current);
  guard(
    sameFile(info, current) &&
      info.size === current.size &&
      info.mtimeMs === current.mtimeMs &&
      info.ctimeMs === current.ctimeMs
  );
}

function copyOne(source: string, dest: string, info: Stats, buffer: Buffer) {
  unchanged(info, inspect(source));
  const fd = openSync(source, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
  try {
    unchanged(info, fstatSync(fd));
    const target = openSync(dest, "wx", 0o600);
    try {
      let remaining = info.size;
      while (remaining > 0) {
        const got = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
        guard(got > 0);
        for (let written = 0; written < got;) {
          const count = writeSync(target, buffer, written, got - written);
          guard(count > 0);
          written += count;
        }
        remaining -= got;
      }
      guard(readSync(fd, buffer, 0, 1, null) === 0 && fstatSync(target).size === info.size);
      unchanged(info, fstatSync(fd));
      fsyncSync(target);
    } finally {
      closeSync(target);
    }
  } finally {
    closeSync(fd);
  }
}

// 传送账号只能建文件，不能建目录。远端名称仅用于查找固定清单，不作为落盘路径。
export function receivePackages(base: string, run: string, dest: string, transfer: DesktopTransfer) {
  owner.shape.run.parse(run);
  const inbox = directory(join(base, "transfer", "inbox"));
  const holder = inspect(inbox);
  guard(holder);
  guard(holder.isDirectory());
  const { dev, ino } = holder;
  const sameInbox = () => {
    const current = inspect(directory(inbox));
    guard(current?.dev === dev && current.ino === ino);
  };
  const remaining = new Set(readdirSync(inbox));
  const files: { source: string; build: (typeof builds)[number]; name: string; info: Stats }[] = [];
  let total = 0;
  for (const build of builds) {
    for (const name of names) {
      const flat = run + "." + build + "." + name;
      if (!remaining.delete(flat)) continue;
      const source = join(inbox, flat);
      const info = inspect(source);
      guard(info && sameFile(info, info));
      total = packageTotal(total, name, info.size);
      files.push({ source, build, name, info });
    }
  }
  guard(files.length > 0 && !remaining.size);
  function recheck() {
    guard(transfer.owners(inbox) === true);
    sameInbox();
    guard(readdirSync(inbox).length === files.length);
    for (const item of files) unchanged(item.info, inspect(item.source));
  }
  recheck();
  mkdirSync(dest);
  for (const build of builds) mkdirSync(join(dest, build));
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (const item of files) copyOne(item.source, join(dest, item.build, item.name), item.info, buffer);
  recheck();
  // 只有受管副本已核验、双方仍允许选版时才可移除。先完整复查，绝不按目录通删。
  return () => {
    recheck();
    for (const item of files) {
      sameInbox();
      unchanged(item.info, inspect(item.source));
      unlinkSync(item.source);
    }
    sameInbox();
    guard(readdirSync(inbox).length === 0);
  };
}
