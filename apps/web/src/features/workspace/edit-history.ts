/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按一次可逆编辑保存相反操作，源码只保留变动文字，表单复用不可变快照。
 */

export type Direction = "undo" | "redo";
export interface History<T> {
  readonly value: T;
  readonly undo: readonly ((value: T) => T)[];
  readonly redo: readonly ((value: T) => T)[];
}
export function initialHistory<T>(value: T): History<T> {
  return { value, undo: [], redo: [] };
}

// 与现有富文本的本次编辑历史深度一致。长篇源码不为每个按键保留整章。
const depth = 100;
export function reverseText(before: string, after: string): (value: string) => string {
  let offset = 0,
    tail = 0;
  const limit = Math.min(before.length, after.length);
  while (offset < limit && before[offset] === after[offset]) offset++;
  while (offset + tail < limit && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
  const removed = before.slice(offset, before.length - tail);
  const end = after.length - tail;
  return (value) => value.slice(0, offset) + removed + value.slice(end);
}

export function moveHistory<T>(
  from: History<T>,
  value: T,
  reverse: (before: T, after: T) => (current: T) => T,
  action: Direction | "edit"
): History<T> {
  const step = reverse(from.value, value);
  if (action === "undo") return { value, undo: from.undo.slice(0, -1), redo: [...from.redo, step] };
  return {
    value,
    undo: [...from.undo.slice(1 - depth), step],
    redo: action === "redo" ? from.redo.slice(0, -1) : []
  };
}

export function shortcut(
  e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "isComposing">
): Direction | null {
  if (e.isComposing || e.altKey || (!e.ctrlKey && !e.metaKey)) return null;
  const key = e.key.toLowerCase();
  if (key === "z") return e.shiftKey ? "redo" : "undo";
  return key === "y" && !e.shiftKey ? "redo" : null;
}
