/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：设备申请和答复可原样粘贴或用文件传递。导出只在明确指定的目录创建全新的公开文件。
 */

import {
  closeSync,
  fchownSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  openSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { DEVICE_BYTES } from "@narrative-maestro/shared";
import { checkedBytes, directory, inspect, localPath, sameFile } from "./files.ts";

export type Ask = (prompt: string) => Promise<string>;
export function publicInput(line: string): Buffer {
  return line.trimStart().startsWith("{") ? Buffer.from(line) : checkedBytes(localPath(line), DEVICE_BYTES);
}
export function exportPublic(folder: string, kind: "request" | "answer", id: string, raw: string): string {
  const dir = directory(localPath(folder));
  const owner = lstatSync(dir);
  if (!/^[a-f0-9-]{36}$/u.test(id) || Buffer.byteLength(raw) > DEVICE_BYTES)
    throw new Error("公开文件格式不符");
  const file = join(dir, "maestro-" + kind + "-" + id + ".json");
  const fd = openSync(file, "wx", 0o600);
  const initial = fstatSync(fd);
  try {
    try {
      writeFileSync(fd, raw);
      // Linux 写作机管理员可交给所选目录的实际用户，文件不向其他用户开放。
      if (process.platform === "linux" && process.geteuid?.() === 0) fchownSync(fd, owner.uid, owner.gid);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!sameFile(initial, inspect(file)) || !checkedBytes(file, DEVICE_BYTES).equals(Buffer.from(raw)))
      throw new Error("导出后无法核实");
    return file;
  } catch (e) {
    if (
      sameFile(initial, inspect(file)) &&
      Buffer.from(raw).subarray(0, inspect(file)?.size).equals(checkedBytes(file, DEVICE_BYTES))
    )
      unlinkSync(file);
    throw e;
  }
}

export async function offer(ask: Ask, kind: "request" | "answer", id: string, raw: string): Promise<void> {
  const title = kind === "request" ? "连接申请" : "连接信息";
  const folder = await ask(
    "要导出" + title + "，请输入已存在的本机目录绝对路径。按回车则显示一行公开信息供复制。"
  );
  if (folder) console.log("已导出" + title, exportPublic(folder, kind, id, raw));
  else {
    console.log("请完整复制以下一行" + title + "，不要增删空格。");
    console.log(raw);
  }
}
