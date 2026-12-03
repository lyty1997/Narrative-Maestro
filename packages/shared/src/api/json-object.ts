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

/** 保留 JSON 自有键，避免重建 record 时静默丢弃 __proto__ 等合法内容。 */
export const JsonObjectSchema = z
  .custom<Record<string, unknown>>(
    (value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
      try {
        const prototype = Reflect.getPrototypeOf(value);
        return prototype === Object.prototype || prototype === null;
      } catch {
        return false;
      }
    },
    { message: "必须为普通 JSON 对象" }
  )
  // 展开会定义自有属性（不会调用 __proto__ setter），也保留原 record 解析器的顶层快照语义。
  .transform((value) => ({ ...value }));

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
  return JsonObjectSchema.transform((value, ctx) => {
    try {
      const structureError = jsonStructureError(value, 1, new WeakSet<object>());
      if (structureError !== undefined) {
        ctx.addIssue({ code: "custom", message: structureError });
        return z.NEVER;
      }

      // 用一次 JSON 往返冻结实际将被传输的值；随后再次检查快照，防止 getter 在两次读取之间改变内容。
      const serialized: unknown = JSON.stringify(value);
      if (typeof serialized !== "string") {
        ctx.addIssue({ code: "custom", message: "对象必须可序列化为 JSON" });
        return z.NEVER;
      }
      if (utf8Encoder.encode(serialized).byteLength > maxBytes) {
        ctx.addIssue({ code: "custom", message: `UTF-8 JSON 序列化后不得超过 ${maxBytes} 字节` });
        return z.NEVER;
      }
      const snapshot: unknown = JSON.parse(serialized);
      const object = JsonObjectSchema.safeParse(snapshot);
      if (!object.success) {
        ctx.addIssue({ code: "custom", message: "序列化结果必须为 JSON 对象" });
        return z.NEVER;
      }
      const snapshotError = jsonStructureError(object.data, 1, new WeakSet<object>());
      if (snapshotError !== undefined) {
        ctx.addIssue({ code: "custom", message: snapshotError });
        return z.NEVER;
      }
      return object.data;
    } catch {
      ctx.addIssue({ code: "custom", message: "对象结构无法安全读取或序列化" });
      return z.NEVER;
    }
  });
}
