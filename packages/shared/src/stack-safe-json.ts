/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：无递归地序列化已校验的 JSON 数据并拒绝循环或非 JSON 值。
 */

interface Frame {
  readonly value: object;
  readonly keys: readonly string[] | null;
  readonly length: number;
  index: number;
}

/** 仅接受 JSON 数据；为完整响应先生成字符串，避免序列化失败后输出部分成功。 */
export function stringifyJsonData(input: unknown): string {
  const chunks: string[] = [];
  const frames: Frame[] = [];
  const ancestors = new WeakSet<object>();

  function append(value: unknown): void {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      typeof value === "number"
    ) {
      if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("响应包含非有限数值");
      chunks.push(JSON.stringify(value));
      return;
    }
    if (typeof value !== "object") throw new TypeError("响应包含非 JSON 值");
    if (ancestors.has(value)) throw new TypeError("响应包含循环引用");
    const array = Array.isArray(value);
    if (!array) {
      const prototype = Reflect.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) throw new TypeError("响应包含非 JSON 对象");
    }
    ancestors.add(value);
    const keys = array ? null : Object.keys(value);
    frames.push({ value, keys, length: array ? value.length : (keys?.length ?? 0), index: 0 });
    chunks.push(array ? "[" : "{");
  }

  append(input);
  while (frames.length > 0) {
    const frame = frames.at(-1);
    if (frame === undefined) break;
    if (frame.index === frame.length) {
      chunks.push(frame.keys === null ? "]" : "}");
      ancestors.delete(frame.value);
      frames.pop();
      continue;
    }
    if (frame.index > 0) chunks.push(",");
    const key = frame.keys === null ? String(frame.index) : frame.keys[frame.index];
    if (key === undefined) throw new TypeError("响应键缺失");
    frame.index += 1;
    if (frame.keys !== null) chunks.push(JSON.stringify(key), ":");
    append(Reflect.get(frame.value, key));
  }
  return chunks.join("");
}

/** 沿用原生 JSON 语义；仅在调用栈不足时对 JSON 数据执行迭代序列化。 */
export function stringifyJsonWithFallback(input: unknown): string | undefined {
  try {
    return JSON.stringify(input);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return stringifyJsonData(input);
  }
}
