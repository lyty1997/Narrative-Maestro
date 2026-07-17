/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义JSON 对象输入边界的共享 wire schema、DTO 与输入边界。
 */

/** JSONB 入站对象的共同安全边界：只收 JSON 值、拒绝循环/过深结构，并按 UTF-8 字节限制大小。 */
import { z } from "zod";

import { PostgresTextSchema } from "./postgres.ts";

const MAX_JSON_NESTING_DEPTH = 20;
const utf8Encoder = new TextEncoder();

function jsonStructureError(value: unknown, depth: number, ancestors: WeakSet<object>): string | undefined {
  if (value === null || typeof value === "boolean") return undefined;
  if (typeof value === "string") {
    return PostgresTextSchema.safeParse(value).success
      ? undefined
      : "字符串值不得包含 PostgreSQL 无法表示的 NUL";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? undefined : "只允许有限数值";
  }
  if (typeof value !== "object") return "只允许 JSON 可表示的值";
  if (depth > MAX_JSON_NESTING_DEPTH) return `嵌套深度不得超过 ${MAX_JSON_NESTING_DEPTH} 层`;
  if (ancestors.has(value)) return "不允许循环引用";

  const isArray = Array.isArray(value);
  if (!isArray) {
    const prototype = Reflect.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return "只允许普通 JSON object";
    for (const key of Object.keys(value)) {
      if (!PostgresTextSchema.safeParse(key).success) {
        return "object key 不得包含 PostgreSQL 无法表示的 NUL";
      }
    }
  }

  ancestors.add(value);
  const children: readonly unknown[] = isArray ? value : Object.values(value);
  for (const child of children) {
    const error = jsonStructureError(child, depth + 1, ancestors);
    if (error !== undefined) return error;
  }
  ancestors.delete(value);
  return undefined;
}

export function createBoundedJsonObjectSchema(maxBytes: number) {
  return z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
    let structureError: string | undefined;
    try {
      structureError = jsonStructureError(value, 1, new WeakSet<object>());
    } catch {
      structureError = "对象结构无法安全读取";
    }
    if (structureError !== undefined) {
      ctx.addIssue({ code: "custom", message: structureError });
      return;
    }

    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "对象必须可序列化为 JSON" });
      return;
    }
    if (utf8Encoder.encode(serialized).byteLength > maxBytes) {
      ctx.addIssue({ code: "custom", message: `UTF-8 JSON 序列化后不得超过 ${maxBytes} 字节` });
    }
  });
}
