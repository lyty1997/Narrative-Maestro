/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 RLS 事务中只读校验当前租户成员和作者计量时区。
 */

import { and, eq, sql } from "drizzle-orm";

import { tenantMembers, users } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { TenantMemberReader } from "../tenant-member-reader.ts";

export class PgTenantMemberReader implements TenantMemberReader {
  constructor(private readonly tx: DbTransaction) {}

  async billingTimezone(): Promise<string> {
    const [owner] = await this.tx
      .select({ zone: users.timezone })
      .from(tenantMembers)
      .innerJoin(users, eq(users.id, tenantMembers.userId))
      .where(
        and(
          eq(tenantMembers.tenantId, sql`current_setting('app.tenant_id',true)::uuid`),
          eq(tenantMembers.userId, sql`current_setting('app.user_id',true)::uuid`)
        )
      );
    if (!owner) throw new Error("计量月份缺少当前作者");
    return owner.zone;
  }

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
