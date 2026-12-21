/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：共用授权期限、配对唯一性和精确到微秒的翻页条件。
 */

import { sql, type SQLWrapper } from "drizzle-orm";
import type { cliGrants, cliCatalogGrants } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { DomainError } from "../../errors.ts";
import { isUniqueViolation } from "./errors.ts";

export const tenantId = sql<string>`current_setting('app.tenant_id', true)::uuid`;
export const userId = sql<string>`current_setting('app.user_id', true)::uuid`;

export function grantState(row: typeof cliGrants | typeof cliCatalogGrants) {
  return sql<string>`CASE WHEN ${row.revokedAt} IS NOT NULL THEN 'revoked'
        WHEN public.cli_session_deadline(${row.sessionDigest}) IS NULL THEN 'session_ended'
        WHEN ${row.expiresAt} <= clock_timestamp() THEN 'expired'
        ELSE 'active' END`;
}
export async function sessionFields(tx: DbTransaction, sessionDigest: string) {
  const [session] = await tx.execute(
    sql`SELECT public.cli_session_deadline(${sessionDigest}) > clock_timestamp() AS live`
  );
  if (session?.["live"] !== true) throw new DomainError("auth.session_expired");
  return {
    tenantId,
    userId,
    sessionDigest,
    createdAt: sql`transaction_timestamp()`,
    lastAuthorActivityAt: sql`transaction_timestamp()`,
    expiresAt: sql`least(public.cli_session_deadline(${sessionDigest}), transaction_timestamp()+interval '60 minutes')`
  };
}

export function pairConflict(error: unknown): never {
  if (isUniqueViolation(error, "cli_pair_codes_pkey")) throw new DomainError("cli.pair_used");
  throw error;
}

// JS Date 会丢掉最后三位微秒，不能用它生成数据库分页键。
export function cursorTime(field: SQLWrapper) {
  return sql<string>`to_char(${field} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}
export function before(
  table: { createdAt: SQLWrapper; id: SQLWrapper },
  cursor: { created_at: string; id: string } | null
) {
  return cursor
    ? sql`(${table.createdAt},${table.id}) < (${cursor.created_at}::timestamptz,${cursor.id}::uuid)`
    : undefined;
}
