/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在原稿与建议上临时换算文本框选区，保留原始换行和完整码点。
 */

import type { KeyboardEvent } from "react";
import { utf16Range, DRAFT_REQUEST_BYTES, type TextRange } from "@narrative-maestro/shared";
import { z } from "zod";
import { checkDraftText } from "./draft-text.ts";

export function visibleText(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n");
}
export function whole(text: string): TextRange {
  return { start: 0, end: z.util.codePointLength(text) };
}

// 部分浏览器在只读框里把方向键当成滚动。只调整当前框的选区，不改原文或文档选择。
export function moveInProposal(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
  const field = event.currentTarget;
  const { key, shiftKey } = event;
  const prev = key === "ArrowLeft",
    next = key === "ArrowRight";
  const edge = key === "Home" || key === "End";
  const all = event.metaKey || event.ctrlKey;
  if (
    !field.readOnly ||
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    event.altKey ||
    (!edge && (all || !(prev || next))) ||
    typeof Intl.Segmenter !== "function"
  )
    return false;
  const { value, selectionStart: start, selectionEnd: end, selectionDirection } = field;
  const [anchor, head] = selectionDirection === "backward" ? [end, start] : [start, end];
  let dest: number;
  if (key === "Home") dest = all || head === 0 ? 0 : value.lastIndexOf("\n", head - 1) + 1;
  else if (key === "End") {
    const eol = all ? -1 : value.indexOf("\n", head);
    dest = eol < 0 ? value.length : eol;
  } else if (!shiftKey && start !== end) dest = prev ? start : end;
  else {
    // 键盘一次移动一个完整字符。提交时仍由 readRange 按原文换算码点。
    const step = new Intl.Segmenter(undefined, { granularity: "grapheme" })
      .segment(value)
      .containing(prev ? head - 1 : head);
    dest = step ? step.index + (prev ? 0 : step.segment.length) : head;
  }
  event.preventDefault();
  if (shiftKey)
    field.setSelectionRange(
      Math.min(anchor, dest),
      Math.max(anchor, dest),
      dest < anchor ? "backward" : "forward"
    );
  else field.setSelectionRange(dest, dest);
  return true;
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
