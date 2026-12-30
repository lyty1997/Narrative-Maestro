/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从签名所指的 Windows 双包只复制允许的文件，按本轮独占目录复核两种构建。
 */
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedBytes, directory, inspect } from "../native/files.ts";
import { digest, packageFor, windowsDesktop } from "../native/package.ts";
import { builds, guard, type Inventory } from "./lab.ts";
import { parseLabRecord } from "./dedicated.ts";
import { packageTotal } from "./desktop-intake.ts";

const win = packageFor("win32");
const payloadLimit = 512 * 1024 * 1024;

function exactContents(dir: string, files: readonly string[]) {
  const entries = readdirSync(directory(dir));
  guard(entries.length === files.length && files.every((name) => entries.includes(name)));
}

// 只读普通文件。复制与核对使用同一份字节，不重新打开传送方可变的路径。
function payload(dir: string, name: string, dest?: string) {
  const bytes = checkedBytes(join(dir, name), name === "manifest.json" ? 65536 : payloadLimit);
  if (dest) writeFileSync(join(dest, name), bytes, { flag: "wx", flush: true });
  return bytes;
}

export function verifyWindowsBuild(dir: string, expected: string, dest?: string) {
  const root = directory(dir);
  if (dest) mkdirSync(dest);
  const bytes = payload(root, "manifest.json", dest);
  const release = parseLabRecord(bytes, win.manifest);
  guard(release.files[windowsDesktop]);
  const names = win.files.filter((file) => Object.hasOwn(release.files, file));
  exactContents(root, [...names, win.setup, "manifest.json"]);
  const actual = digest(digest(payload(root, win.setup, dest)) + ":" + digest(bytes));
  guard(actual === expected);
  for (const file of names) guard(digest(payload(root, file, dest)) === release.files[file]);
  return { exe: join(root, win.setup), release, actual };
}

export function verifyDesktopBuilds(root: string, slot: Inventory, dest?: string) {
  exactContents(root, builds);
  let total = 0;
  for (const build of builds) {
    const path = directory(join(root, build));
    for (const name of readdirSync(path)) {
      const file = inspect(join(path, name));
      guard(file && file.isFile() && file.nlink === 1);
      total = packageTotal(total, name, file.size);
    }
  }
  if (dest) {
    guard(!inspect(dest));
    mkdirSync(dest);
  }
  for (const build of builds) {
    const result = verifyWindowsBuild(join(root, build), slot.packages[build], dest && join(dest, build));
    guard(result.release.version === slot.version);
  }
}
