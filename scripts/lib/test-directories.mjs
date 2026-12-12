/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：检查测试目录是否可用，并仅清理归属本次运行的目录。
 */
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

/** @param {unknown} error */
function isMissing(error) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** @param {string} directory */
export async function assertTestDirectoryAvailable(directory) {
  try {
    await lstat(directory);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  throw new Error(`测试目录已存在，拒绝使用：${directory}`);
}

/** @param {string} directory @param {string} expectedMarker */
export async function cleanupTestDirectory(directory, expectedMarker) {
  let entry;
  try {
    entry = await lstat(directory);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (!entry.isDirectory() || entry.isSymbolicLink())
    throw new Error(`测试目录类型不符，拒绝删除：${directory}`);
  const markerPath = join(directory, ".nm-test-owner");
  let markerEntry;
  try {
    markerEntry = await lstat(markerPath);
  } catch (error) {
    if (isMissing(error)) throw new Error(`测试目录缺少归属标记，拒绝删除：${directory}`);
    throw error;
  }
  if (
    !markerEntry.isFile() ||
    markerEntry.isSymbolicLink() ||
    (await readFile(markerPath, "utf8")) !== expectedMarker
  )
    throw new Error(`测试目录归属不符，拒绝删除：${directory}`);
  await rm(directory, { recursive: true });
}
