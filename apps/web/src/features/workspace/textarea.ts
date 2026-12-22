/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在浏览器多行输入与原始文字之间映射局部编辑，保留未经改动的换行。
 */

export function textareaText(value: string): string {
  // HTML textarea 的 value 总是 LF。原文与撤销目标仍按未经浏览器折叠的字节保存。
  return value.replace(/\r\n?/gu, "\n");
}

// 只替换实际变动的区间。浏览器将 CRLF 和单独的 CR 都显示成一个 LF，
// 用原文两端定位未变的部分，避免修改末段时连带改写前面的公式或代码。
export function sourceEdit(value: string, next: string, origin?: string): string {
  if (origin !== undefined && next === textareaText(origin)) return origin;
  if (!value.includes("\r")) return next;
  let left = 0;
  let start = 0;
  while (left < value.length && (value[left] === "\r" ? "\n" : value[left]) === next[start]) {
    left += value.startsWith("\r\n", left) ? 2 : 1;
    start++;
  }
  let right = value.length;
  let end = next.length;
  while (right > left && end > start) {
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
