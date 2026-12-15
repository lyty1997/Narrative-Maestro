/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：保留换行和空白，按原始文本在浏览器内有界地计算工作稿差异。
 */

import { diffLines } from "diff";

type Change = "same" | "added" | "removed" | "before" | "after";
export interface ComparisonLine {
  readonly kind: Change;
  readonly left: number | null;
  readonly right: number | null;
  readonly content: string;
  readonly ending: "LF" | "CRLF" | "无换行";
}

export type LineComparison =
  | { readonly kind: "equal" }
  | { readonly kind: "limited"; readonly reason: "size" | "lines" | "work" }
  | { readonly kind: "compared"; readonly lines: readonly ComparisonLine[] };

// jsdiff 的超时不覆盖分词。先用有界扫描限制输入行数，避免大量空行耗时和 DOM 膨胀。
// 单个码点最多占两个 UTF-16 单元。保留完整的百万码点读取范围，编辑长度由共享协议另判。
function tooManyLines(text: string): boolean {
  let offset = 0;
  for (let count = 0; offset < text.length; count++) {
    if (count >= 2000) return true;
    const end = text.indexOf("\n", offset);
    if (end < 0) return false;
    offset = end + 1;
  }
  return false;
}

function splitLines(value: string): string[] {
  const lines: string[] = [];
  let offset = 0;
  while (offset < value.length) {
    const end = value.indexOf("\n", offset);
    const next = end < 0 ? value.length : end + 1;
    lines.push(value.slice(offset, next));
    offset = next;
  }
  return lines;
}

export function compareLines(base: string, head: string): LineComparison {
  if (base === head) return { kind: "equal" };
  if (base.length > 2_000_000 || head.length > 2_000_000) return { kind: "limited", reason: "size" };
  if (tooManyLines(base) || tooManyLines(head)) return { kind: "limited", reason: "lines" };
  const chunks = diffLines(base, head, { maxEditLength: 400, timeout: 36 });
  if (!chunks) return { kind: "limited", reason: "work" };
  let left = 0,
    right = 0;
  const lines: ComparisonLine[] = [];
  for (const [index, chunk] of chunks.entries()) {
    // 连续的删、增块里按顺序配对修改行。更多的行仍明确标成独立的新增或删除。
    const adjacent = chunk.added ? chunks[index - 1] : chunks[index + 1];
    const paired =
      adjacent && ((chunk.added && adjacent.removed) || (chunk.removed && adjacent.added))
        ? adjacent.count
        : 0;
    for (const [line, raw] of splitLines(chunk.value).entries()) {
      const ending = raw.endsWith("\r\n") ? "CRLF" : raw.endsWith("\n") ? "LF" : "无换行";
      lines.push({
        kind: chunk.added
          ? line < paired
            ? "after"
            : "added"
          : chunk.removed
            ? line < paired
              ? "before"
              : "removed"
            : "same",
        left: chunk.added ? null : ++left,
        right: chunk.removed ? null : ++right,
        content: ending === "无换行" ? raw : raw.slice(0, ending === "CRLF" ? -2 : -1),
        ending
      });
    }
  }
  return { kind: "compared", lines };
}
