/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在原稿与建议上临时换算文本框选区，保留原始换行和完整码点。
 */

import { utf16Range, DRAFT_REQUEST_BYTES, type TextRange } from "@narrative-maestro/shared";
import { z } from "zod";
import { checkDraftText } from "./draft-text.ts";

export function visibleText(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n");
}
export function whole(text: string): TextRange {
  return { start: 0, end: z.util.codePointLength(text) };
}

// textarea 合并 CRLF，浏览器按 UTF-16 偏移。只认这一份原稿的边界，不搜索相同句子。
export function readRange(
  raw: string,
  field: Pick<HTMLTextAreaElement, "value" | "selectionStart" | "selectionEnd"> | null
): TextRange | null {
  if (field?.value !== visibleText(raw)) return null;
  const { selectionStart: left, selectionEnd: right } = field;
  let units = 0,
    points = 0,
    start = -1;
  for (let offset = 0; offset < raw.length;) {
    if (units === left) start = points;
    if (units === right) return start < 0 ? null : { start, end: points };
    if (units > right) return null;
    if (raw.startsWith("\r\n", offset)) {
      offset += 2;
      points += 2;
      units++;
    } else {
      const size = (raw.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1;
      offset += size;
      points++;
      units += size;
    }
  }
  if (units === left) start = points;
  return units === right && start >= 0 ? { start, end: points } : null;
}

export function spliceSelection(
  text: string,
  candidate: string,
  source: TextRange,
  target: TextRange
): string | null {
  const from = utf16Range(candidate, source),
    to = utf16Range(text, target);
  if (!from || !to || from.start === from.end) return null;
  const result = text.slice(0, to.start) + candidate.slice(from.start, from.end) + text.slice(to.end);
  if (
    checkDraftText(result) !== null ||
    new TextEncoder().encode(JSON.stringify(result)).byteLength > DRAFT_REQUEST_BYTES
  )
    return null;
  return result;
}
