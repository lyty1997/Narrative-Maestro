/**
 * keyset 分页游标的不透明编解码（base64url(JSON)）。前端拿到当不透明串回传，不解析内部结构。
 * 解码出 unknown，由各 Repository 用 zod 校验自己的游标形状（避免 any 蔓延）。
 */
import { Buffer } from "node:buffer";

import type { Page } from "../../context.ts";

export function encodeCursor(value: Readonly<Record<string, string | number>>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): unknown {
  const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  return parsed;
}

/**
 * keyset 分页收尾：查询时多取一行（limit+1）判断是否还有下一页。
 * 有则裁到 limit 行、用最后一行算 nextCursor；否则 nextCursor=null。
 */
export function toPage<T>(rows: readonly T[], limit: number, cursorOf: (row: T) => string): Page<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  const nextCursor = hasMore && last !== undefined ? cursorOf(last) : null;
  return { items, nextCursor };
}
