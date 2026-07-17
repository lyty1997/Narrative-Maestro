/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：编码、解码并校验 PostgreSQL keyset 分页 cursor。
 */

/**
 * keyset 分页游标的不透明编解码（base64url(JSON)）。前端拿到当不透明串回传，不解析内部结构。
 * 解码出 unknown，由各 Repository 用 zod 校验自己的游标形状（避免 any 蔓延）。
 */
import { Buffer } from "node:buffer";

import { z } from "zod";

import type { Page } from "../../context.ts";
import { DomainError } from "../../errors.ts";

// z.iso.datetime() 接受 ISO 8601 的 year 0000，但 PostgreSQL timestamptz 没有 year zero，会在扩展查询参数
// 强转时抛 22008。游标值域必须先收窄到 PG 可接受子集，避免伪造游标把客户端错误推成 500（#68 复核）。
export const PostgresTimestamptzCursorSchema = z.iso
  .datetime()
  .refine((value) => !value.startsWith("0000-"), { message: "PostgreSQL timestamptz 不接受 year 0000" });

// PostgreSQL text 不接受 NUL（U+0000）；普通 z.string() 会放行，驱动编码参数时抛 22021。
export const PostgresTextCursorSchema = z.string().refine((value) => !value.includes("\u0000"), {
  message: "PostgreSQL text 不接受 NUL"
});

export function encodeCursor(value: Readonly<Record<string, string | number>>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): unknown {
  const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  return parsed;
}

/**
 * 解码 + 按 schema 校验游标，把三类「非法游标」统一翻成 request.invalid_cursor(400)（契约 §1.4/§1.5.1，#27/#68）：
 *   ① 字符集合法但内容非 JSON 的串 → decodeCursor 内 JSON.parse 抛 SyntaxError；
 *   ② 把 A 列表的游标回传 B 列表（跨列表）→ 字段/形状不符 → schema 校验失败（ZodError）。
 *   ③ 形状正确但字段值超出 PG 排序键值域（如 chapter_number 小数 / int4 越界、year 0000、text NUL）
 *      → schema 值级校验失败（ZodError）。
 *
 * 为何在这里翻译：route-helpers.parsePageQuery 只校验 base64url 字符集（§1.5.2），不做 JSON.parse / 形状校验；
 * 若各 repo 直接 `schema.parse(decodeCursor(...))` 裸抛 SyntaxError/ZodError，二者都不是 DomainError/AppError，
 * 会被全局 onError 落成 system.unknown(500)——把「客户端传了坏游标」误报成「服务器内部错误」。DomainError 是
 * 传输无关的（apps/api 边界据 code 映射 400），故在此收敛，三个 list repo 统一改调本 helper（不再各自裸 parse）。
 *
 * 注意只把 SyntaxError / ZodError 归为 invalid_cursor；其它未预期错误照常上抛（不吞非游标类真错误，不埋雷）。
 */
export function decodeAndParseCursor<T>(cursor: string, schema: z.ZodType<T>): T {
  let decoded: unknown;
  try {
    decoded = decodeCursor(cursor);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new DomainError("request.invalid_cursor", {
        cause: err,
        message: "游标解析失败：内容非合法 JSON"
      });
    }
    throw err; // 非 SyntaxError 的未预期错误照常上抛，不误吞。
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    throw new DomainError("request.invalid_cursor", {
      cause: parsed.error,
      message: "游标结构或字段值不符"
    });
  }
  return parsed.data;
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
