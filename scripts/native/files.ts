/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：限制用户级安装路径，拒绝越界、链接、非普通文件及读取期间的替换。
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats
} from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, parse, sep } from "node:path";
import {
  client,
  decode,
  digest,
  encode,
  releaseFiles,
  receipt,
  type Manifest,
  type Registration
} from "./package.ts";

export function inspect(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

// 路径来自作者首次安装时的明确选择，不解析 ~、环境变量、网络路径或当前工作目录。
export function localPath(path: string): string {
  const { root } = parse(path);
  const pieces = path.slice(root.length).split(sep);
  if (
    !isAbsolute(path) ||
    normalize(path) !== path ||
    !pieces.at(-1) ||
    pieces.includes("..") ||
    /[\p{Cc}\p{Cf}]/u.test(path) ||
    (process.platform === "win32" &&
      (!/^[A-Za-z]:\\$/u.test(root) ||
        pieces.some(
          (p) => /[<>:"|?*]|[. ]$/u.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu.test(p)
        )))
  ) {
    throw new Error("请选择本机用户目录中的绝对路径");
  }
  return path;
}

export function directory(path: string): string {
  const { root } = parse(localPath(path));
  let here = root;
  for (const piece of path.slice(root.length).split(sep)) {
    here = join(here, piece);
    const info = lstatSync(here);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("目录不能经过链接");
  }
  // NTFS 短路径和长路径可指向同一个目录。逐层拒绝链接后核对卷与文件号，登记采用长路径。
  const before = lstatSync(path, { bigint: true });
  const canonical = localPath(realpathSync.native(path));
  const resolved = lstatSync(canonical, { bigint: true });
  if (
    !before.isDirectory() ||
    !resolved.isDirectory() ||
    before.dev !== resolved.dev ||
    before.ino !== resolved.ino
  )
    throw new Error("安装目录被替换");
  return canonical;
}

export function sameFile(a: Stats, b: Stats | undefined): boolean {
  return !!b && a.dev === b.dev && a.ino === b.ino && b.isFile() && b.nlink === 1;
}

export function checkedBytes(path: string, max = 64 * 1024): Buffer {
  directory(dirname(path));
  const before = lstatSync(path);
  if (!sameFile(before, before) || before.size > max) throw new Error("文件类型或大小不符");
  const fd = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
  try {
    if (!sameFile(before, fstatSync(fd))) throw new Error("文件已替换");
    const bytes = readFileSync(fd);
    if (bytes.length !== before.size || !sameFile(before, inspect(path)))
      throw new Error("文件在读取时已更改");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function readRegistration(root: string): Registration | undefined {
  if (!inspect(root)) return;
  const location = directory(root);
  const path = join(location, receipt);
  if (!inspect(path)) return;
  return decode(checkedBytes(path).toString("utf8"), location);
}

export function fileHash(path: string): string {
  return digest(checkedBytes(path, 512 * 1024 * 1024));
}

export function verifyFiles(dir: string, release: Manifest): void {
  for (const name of releaseFiles(release)) {
    if (fileHash(join(dir, name)) !== release.files[name]) throw new Error("文件校验失败");
  }
}

export function installed(executable: string): Registration {
  const dir = directory(dirname(executable));
  const row = readRegistration(dirname(dir));
  if (row?.path !== join(dir, basename(executable)) || fileHash(executable) !== row.package.files[client])
    throw new Error("入口与登记不符");
  return row;
}

export class EntryChanged extends Error {}

// 运行中的进程只能继续原委托，不能跟着升级、重配或卸载切到新入口。
export function requireCurrent(initial: Registration): void {
  try {
    const dir = dirname(initial.path);
    directory(dir);
    const current = readRegistration(dirname(dir));
    if (current && encode(current) === encode(initial)) return;
  } catch (cause) {
    throw new EntryChanged("无法确认原登记", { cause });
  }
  throw new EntryChanged("原登记已变化");
}
