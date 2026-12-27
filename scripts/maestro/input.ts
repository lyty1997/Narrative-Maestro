/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐块解析有界标准输入，超限丢弃到换行并允许下一条命令继续。
 */

import type { Readable } from "node:stream";

export const MAX_LINE_BYTES = 4 * 1024 * 1024;
// null 表示超限，undefined 表示损坏的编码。两者都不能当作普通空行。
export type InputLine = string | null | undefined;

// 固定缓冲区避免单条未结束输入无限占用内存，空行和超长行各占一个结果。
export async function* lines(input: Readable): AsyncGenerator<InputLine> {
  const buffer = Buffer.alloc(MAX_LINE_BYTES);
  let used = 0;
  const decode = (): InputLine => {
    if (used > MAX_LINE_BYTES) return null;
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, used));
    } catch {
      return undefined;
    }
  };
  for await (const chunk of input) {
    if (!Buffer.isBuffer(chunk)) throw new Error("需要字节流");
    let start = 0;
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      const end = lf === -1 ? chunk.length : lf;
      if (used <= MAX_LINE_BYTES) {
        if (end - start <= MAX_LINE_BYTES - used) {
          chunk.copy(buffer, used, start, end);
          used += end - start;
        } else used = MAX_LINE_BYTES + 1;
      }
      if (lf === -1) break;
      yield decode();
      used = 0;
      start = lf + 1;
    }
  }
  if (used > 0) yield decode();
}

// 这些命令只有扁平字段。语法交给 JSON.parse，核对字符串外的冒号总数，
// 连转义拼写相同的成员也不能重复。未知字段交给各自的严格 schema。
export function commandObject(line: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  let count = 0,
    quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted && c === "\\") {
      i++;
      continue;
    }
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === ":") count++;
  }
  if (Object.keys(value).length !== count) return undefined;
  return Object.fromEntries(Object.entries(value));
}
