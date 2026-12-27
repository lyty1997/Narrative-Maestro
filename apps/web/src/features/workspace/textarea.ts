/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在浏览器多行输入与原始文字之间映射局部编辑，保留未经改动的换行。
 */

import type { ChangeEvent } from "react";

export function textareaText(value: string): string {
  // HTML textarea 的 value 总是 LF。原文与撤销目标仍按未经浏览器折叠的字节保存。
  return value.replace(/\r\n?/gu, "\n");
}

type Range = Readonly<{ start: number; end: number }>;

// textarea 的选区是折叠换行后的 UTF-16 下标。重复行仅凭新旧内容不能判断删除了哪一行。
// 原生 beforeinput 覆盖剪切、删除和粘贴。没有前置事件的删除还可用输入后的光标定位。
export function sourceField(value: string, change: (text: string) => void, origin?: string) {
  const displayed = textareaText(value);
  let range: Range | undefined;
  return {
    value: displayed,
    ref(field: HTMLTextAreaElement | null) {
      if (!field) return;
      const before = () => {
        range = { start: field.selectionStart, end: field.selectionEnd };
      };
      field.addEventListener("beforeinput", before);
      return () => {
        field.removeEventListener("beforeinput", before);
      };
    },
    onChange({ currentTarget: field, nativeEvent }: ChangeEvent<HTMLTextAreaElement>) {
      const removed = displayed.length - field.value.length;
      if (
        removed > 0 &&
        (!range || range.start === range.end) &&
        nativeEvent instanceof InputEvent &&
        nativeEvent.inputType.startsWith("delete")
      ) {
        range = { start: field.selectionStart, end: field.selectionStart + removed };
      }
      const edit = sourceEdit(value, field.value, origin, range);
      range = undefined;
      change(edit);
    }
  };
}

export function sourceEdit(value: string, next: string, origin?: string, range?: Range): string {
  // 整段还原时可以找回原始换行。局部编辑也可能碰巧与起点同文，仍以实际留下的行作准。
  if (
    origin !== undefined &&
    (!range || (range.start === 0 && range.end === textareaText(value).length)) &&
    next === textareaText(origin)
  )
    return origin;
  if (!value.includes("\r")) return next;
  // 输入法等可修改选区外的文本。只采纳能用未改动两端核实的范围，否则按实际差异还原。
  let prefix = next.length,
    suffix = 0;
  if (range) {
    const displayed = textareaText(value);
    const after = next.length - (displayed.length - range.end);
    if (
      after >= range.start &&
      next.startsWith(displayed.slice(0, range.start)) &&
      next.endsWith(displayed.slice(range.end))
    ) {
      prefix = range.start;
      suffix = after;
    }
  }
  let left = 0;
  let start = 0;
  while (
    start < prefix &&
    left < value.length &&
    (value[left] === "\r" ? "\n" : value[left]) === next[start]
  ) {
    left += value.startsWith("\r\n", left) ? 2 : 1;
    start++;
  }
  let right = value.length;
  let end = next.length;
  while (right > left && end > start && end > suffix) {
    const last = value[right - 1];
    if ((last === "\r" ? "\n" : last) !== next[end - 1]) break;
    right -= value.endsWith("\r\n", right) ? 2 : 1;
    end--;
  }
  const tail = next.slice(start, end) + value.slice(right);
  // 两个独立换行在编辑后相邻时，不能意外合并成一个 CRLF。
  const split = value[left - 1] === "\r" && tail.startsWith("\n") ? "\n" : "";
  return value.slice(0, left) + split + tail;
}
