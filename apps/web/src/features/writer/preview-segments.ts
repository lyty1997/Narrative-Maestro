/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为 Writer 长流 preview 提供纯函数、结构共享且 O(1) append 的持久分段序列。
 */

export type WriterPreviewSegments<T> =
  | {
      readonly kind: "empty";
      readonly count: 0;
    }
  | {
      readonly kind: "segment";
      readonly count: number;
      readonly value: T;
      readonly previous: WriterPreviewSegments<T>;
    };

const EMPTY_PREVIEW_SEGMENTS = Object.freeze({ kind: "empty", count: 0 } as const);

export function createWriterPreviewSegments<T>(): WriterPreviewSegments<T> {
  return EMPTY_PREVIEW_SEGMENTS;
}

/** append 只读取旧 tail 的 count 并保留其引用，不扫描、复制或修改历史前缀。 */
export function appendWriterPreviewSegment<T>(
  segments: WriterPreviewSegments<T>,
  value: T
): WriterPreviewSegments<T> {
  return {
    kind: "segment",
    count: segments.count + 1,
    value,
    previous: segments
  };
}

/** presentation 边界需要完整顺序时单次迭代 materialize；不用递归，长流不会消耗调用栈。 */
export function materializeWriterPreviewSegments<T>(segments: WriterPreviewSegments<T>): readonly T[] {
  const values: T[] = [];
  values.length = segments.count;
  let index = segments.count - 1;
  let cursor = segments;
  while (cursor.kind === "segment") {
    if (index < 0) throw new Error("Writer preview segments count 与持久链长度不一致");
    values[index] = cursor.value;
    index -= 1;
    cursor = cursor.previous;
  }
  if (index !== -1) throw new Error("Writer preview segments count 与持久链长度不一致");
  return values;
}
