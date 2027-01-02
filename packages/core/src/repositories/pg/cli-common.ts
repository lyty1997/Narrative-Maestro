/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：共用授权期限、配对唯一性和精确到微秒的翻页条件。
 */

import { useShared } from "./cli-channel.ts";
import { CliBindingSchema } from "@narrative-maestro/shared";
import { sql, type SQLWrapper } from "drizzle-orm";
import type { cliGrants, cliCatalogGrants } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { DomainError } from "../../errors.ts";
import type { CliGrantInsert } from "../cli-repository.ts";
import { isCheckViolation, isUniqueViolation } from "./errors.ts";

export const tenantId = sql<string>`current_setting('app.tenant_id', true)::uuid`;
export const userId = sql<string>`current_setting('app.user_id', true)::uuid`;

export function grantBinding(row: typeof cliGrants | typeof cliCatalogGrants) {
  return sql`(SELECT binding FROM public.cli_owned_pair(${row.pairSessionId}))`.mapWith((value) =>
    CliBindingSchema.parse(value)
  );
}

export async function preparePair(
  tx: DbTransaction,
  input: { pairCode: string; pairSessionId?: string; shared?: true }
) {
  if (input.pairSessionId === undefined) return;
  await useShared(tx, input);
  const [row] = await tx.execute(
    sql`SELECT public.cli_pending_pair(${input.pairSessionId}::uuid,${input.pairCode}) AS result`
  );
  if (row?.["result"] === "used") throw new DomainError("cli.pair_used");
  if (row?.["result"] !== "pending") throw new DomainError("cli.grant_invalid");
}

export async function prepareHandoff(tx: DbTransaction, input: CliGrantInsert) {
  await useShared(tx, input);
  const [row] = await tx.execute(sql`SELECT public.cli_prepare_handoff(
     ${input.projectId}::uuid,${input.expectedGrantId ?? null}::uuid,${input.pairSessionId ?? null}::uuid,
     ${input.pairCode},${input.sessionDigest}) AS result`);
  const result = row?.["result"];
  if (result === "ready") return;
  if (result === "invalid") throw new DomainError("cli.grant_invalid");
  if (result === "used") throw new DomainError("cli.pair_used");
  if (result === "changed") throw new DomainError("cli.handoff_changed");
  if (result === "login_ended") throw new DomainError("auth.session_expired");
  if (result === "missing") throw new DomainError("cli.resource_not_found");
  throw new Error("无法核实单书授权交接结果");
}

export function grantState(row: typeof cliGrants | typeof cliCatalogGrants) {
  return sql<string>`CASE WHEN ${row.revokedAt} IS NOT NULL THEN 'revoked'
        WHEN ${row.pairSessionId} IS NOT NULL AND NOT EXISTS(SELECT FROM public.cli_owned_pair(${row.pairSessionId}) WHERE enabled) THEN 'revoked'
        WHEN public.cli_session_deadline(${row.sessionDigest}) IS NULL THEN 'session_ended'
        WHEN ${row.expiresAt} <= clock_timestamp() THEN 'expired'
        ${"retiredAt" in row ? sql`WHEN ${row.retiredAt} IS NOT NULL THEN 'session_ended'` : sql.empty()}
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
  if (isUniqueViolation(error, "cli_single_active_book")) throw new DomainError("cli.handoff_changed");
  if (isCheckViolation(error, "cli_pair_pending")) throw new DomainError("cli.grant_invalid");
  if (
    [
      "cli_pair_codes_pkey",
      "cli_project_pair_session",
      "cli_catalog_pair_session",
      "cli_pair_sessions_proof_digest_key"
    ].some((name) => isUniqueViolation(error, name))
  )
    throw new DomainError("cli.pair_used");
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
