/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 RLS 事务中只读校验自动审核请求用户属于当前租户。
 */

import { and, eq, sql } from "drizzle-orm";

import { tenantMembers } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { TenantMemberReader } from "../tenant-member-reader.ts";

export class PgTenantMemberReader implements TenantMemberReader {
  constructor(private readonly tx: DbTransaction) {}

  async isCurrentTenantMember(userId: string): Promise<boolean> {
    const rows = await this.tx
      .select({ userId: tenantMembers.userId })
      .from(tenantMembers)
      .where(
        and(
          eq(tenantMembers.tenantId, sql`current_setting('app.tenant_id', true)::uuid`),
          eq(tenantMembers.userId, userId)
        )
      )
      .limit(1);
    return rows.length === 1;
  }
}
