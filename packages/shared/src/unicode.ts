/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供跨包复用的 UTF-16 安全切片边界工具。
 */

/** 把候选结束偏移回退到不会拆开 surrogate pair 的 UTF-16 边界。 */
export function adjustUtf16SliceEnd(value: string, proposedEnd: number): number {
  if (!Number.isSafeInteger(proposedEnd) || proposedEnd < 0 || proposedEnd > value.length) {
    throw new RangeError(`UTF-16 切片结束偏移越界：${String(proposedEnd)}`);
  }
  if (proposedEnd === 0 || proposedEnd === value.length) return proposedEnd;

  const lastCodeUnit = value.charCodeAt(proposedEnd - 1);
  const nextCodeUnit = value.charCodeAt(proposedEnd);
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff && nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff
    ? proposedEnd - 1
    : proposedEnd;
}
