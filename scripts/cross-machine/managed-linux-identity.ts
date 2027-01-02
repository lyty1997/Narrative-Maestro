/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在专机本地准备独立的回执身份，原件缺失或身份不符时保留现场。
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { checkedBytes, directory, inspect, sameFile } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";

const state = "nm348-writer";
const pub = "writer.pub";
const priv = "private";
const secret = "writer.pk8";

function owned(path: string, folder: boolean, mode?: number) {
  const entry = lstatSync(path);
  guard(folder ? entry.isDirectory() && path === directory(path) : sameFile(entry, entry));
  guard(entry.uid === process.geteuid?.() && entry.gid === process.getegid?.());
  guard(mode === undefined ? !(entry.mode & 0o022) : (entry.mode & 0o7777) === mode);
  return entry;
}

function persist(path: string) {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function create(path: string, bytes: Buffer, mode: number) {
  const fd = openSync(path, "wx", 0o400);
  try {
    writeFileSync(fd, bytes);
    fchmodSync(fd, mode);
    fsyncSync(fd);
    guard(sameFile(fstatSync(fd), owned(path, false, mode)));
  } finally {
    closeSync(fd);
  }
}
function publicFile(key: KeyObject) {
  return Buffer.from(
    createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64url") + "\n",
    "ascii"
  );
}

// 用于首次准备和原号复核。只导出公开文件的摘要，不提供私钥读取或通用签发入口。
function inspectPair(root: string, mode: number) {
  const parent = owned(root, true, mode);
  const dir = join(root, priv);
  owned(dir, true, 0o700);
  const names = readdirSync(root);
  guard(names.length === 2 && names.includes(priv) && names.includes(pub));
  const files = readdirSync(dir);
  guard(files.length === 1 && files[0] === secret);
  const path = join(dir, secret);
  const before = owned(path, false, 0o400);
  const bytes = checkedBytes(path, 128);
  try {
    const key = createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
    guard(key.asymmetricKeyType === "ed25519");
    const canonical = key.export({ type: "pkcs8", format: "der" });
    try {
      guard(bytes.equals(canonical));
    } finally {
      canonical.fill(0);
    }
    const expected = publicFile(key);
    const publicPath = join(root, pub);
    owned(publicPath, false, 0o444);
    guard(checkedBytes(publicPath, 60).equals(expected));
    const after = owned(path, false, 0o400);
    const current = owned(root, true, mode);
    guard(
      sameFile(before, after) &&
        before.ctimeMs === after.ctimeMs &&
        parent.dev === current.dev &&
        parent.ino === current.ino &&
        parent.ctimeMs === current.ctimeMs
    );
    return digest(expected);
  } finally {
    bytes.fill(0);
  }
}

export function preparedWriterIdentity(parent: string) {
  owned(parent, true);
  const root = join(parent, state);
  if (!inspect(root)) return undefined;
  return inspectPair(root, 0o711);
}

// 父目录由固定本机程序提供。仅创建全新目录，失败不删除、不覆盖、也不修补旧身份。
// 直到原件写回、同步并交叉核实前，目录始终不对普通账号开放。
export function prepareWriterIdentity(parent: string, assertLocal: () => void) {
  guard(process.platform === "linux");
  assertLocal();
  guard(preparedWriterIdentity(parent) === undefined);
  const root = join(parent, state);
  const dir = join(root, priv);
  mkdirSync(root, { mode: 0o700 });
  owned(root, true, 0o700);
  persist(parent);
  mkdirSync(dir, { mode: 0o700 });
  owned(dir, true, 0o700);
  const { privateKey } = generateKeyPairSync("ed25519");
  const bytes = privateKey.export({ type: "pkcs8", format: "der" });
  try {
    create(join(dir, secret), bytes, 0o400);
  } finally {
    bytes.fill(0);
  }
  persist(dir);
  const published = publicFile(privateKey);
  create(join(root, pub), published, 0o444);
  persist(root);
  guard(inspectPair(root, 0o700) === digest(published));
  assertLocal();
  chmodSync(root, 0o711);
  persist(root);
  const hash = preparedWriterIdentity(parent);
  guard(hash === digest(published));
  return hash;
}
