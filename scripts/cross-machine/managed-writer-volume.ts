/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只读核实受管目录所在卷、普通用户可用块及剩余文件节点。
 */
import { lstatSync, statfsSync } from "node:fs";
import { guard } from "./lab.ts";

export const historyRoot = "/home/lyty/nm348-lab";
const invalidCount = 1n << 63n;

// 不使用 root 可用的保留块。两次读目录身份，拒绝换卷、替换及没有节点统计的文件系统。
export function writerVolume(root: string) {
  const before = lstatSync(root, { bigint: true });
  guard(before.isDirectory());
  const { bsize, blocks, bfree, bavail, files, ffree } = statfsSync(root, { bigint: true });
  const after = lstatSync(root, { bigint: true });
  guard(after.isDirectory() && before.dev === after.dev && before.ino === after.ino);
  guard(
    [before.dev, before.ino, bsize, blocks, bfree, bavail, files, ffree].every(
      (n) => typeof n === "bigint" && n > 0n && n < invalidCount
    ) &&
      bavail <= bfree &&
      bfree <= blocks &&
      ffree <= files
  );
  return { dev: before.dev, bsize, available: bavail, freeNodes: ffree };
}
