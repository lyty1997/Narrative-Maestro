/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：读取本地生成接口的逐事件输出，按短流和实时流共用的结构校验。
 */

import { WriterSseChunkSchema, type WriterSseChunk } from "@narrative-maestro/shared";

export function readSseChunks(text: string): readonly WriterSseChunk[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => {
      const value: unknown = JSON.parse(line.slice("data: ".length));
      return WriterSseChunkSchema.parse(value);
    });
}
