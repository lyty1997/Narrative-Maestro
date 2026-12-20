/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按 Unicode 码点切分原件，只在执行采纳时定位原文及候选。
 */

export const DRAFT_CODE_POINT_LIMIT = 500_000;
export const DRAFT_REQUEST_BYTES = 4 * 1024 * 1024;
export interface TextRange {
  readonly start: number;
  readonly end: number;
}

/** 不展开整本字符数组，也不把越界位置夹到末尾。 */
export function utf16Range(text: string, range: TextRange): TextRange | null {
  const { start, end } = range;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > text.length
  )
    return null;
  let i = 0,
    from = 0,
    offset = 0;
  for (const ch of text) {
    if (i === start) from = offset;
    if (i === end) return { start: from, end: offset };
    offset += ch.length;
    i++;
  }
  return i === end ? { start: i === start ? offset : from, end: offset } : null;
}
