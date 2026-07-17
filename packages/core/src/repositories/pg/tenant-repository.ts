/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现租户的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * TenantRepository 的 PG 实现（§8.4）。服务 AuthService.ensureDefaultTenant，跑在 withSystemTransaction
 * （system_role，BYPASSRLS）——登录期还没 tenantId，无法靠 RLS 按 user_id 查 membership，故走系统池。
 * 默认 tenant bootstrap 的并发幂等由唯一索引 tenant_members(user_id) WHERE role='owner' 兜底（migration 0001）。
 */
import { and, eq } from "drizzle-orm";

import type { UserId } from "../../context.ts";
import { tenantMembers, tenants } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { TenantMemberRecord, TenantRecord } from "../../domain/records.ts";
import type { TenantInsert, TenantRepository } from "../tenant-repository.ts";
import { requireRow } from "./mappers.ts";

export class PgTenantRepository implements TenantRepository {
  constructor(private readonly tx: DbTransaction) {}

  async findOwnerTenantByUser(userId: UserId): Promise<TenantRecord | null> {
    const rows = await this.tx
      .select({
        id: tenants.id,
        name: tenants.name,
        ownerUserId: tenants.ownerUserId,
        plan: tenants.plan,
        createdAt: tenants.createdAt
      })
      .from(tenants)
      .innerJoin(tenantMembers, eq(tenantMembers.tenantId, tenants.id))
      .where(and(eq(tenantMembers.userId, userId), eq(tenantMembers.role, "owner")))
      .limit(1);
    return rows[0] ?? null;
  }

  async insertTenantWithOwner(
    input: TenantInsert
  ): Promise<{ tenant: TenantRecord; member: TenantMemberRecord }> {
    const tenantRows = await this.tx
      .insert(tenants)
      .values({ id: input.id, name: input.name, ownerUserId: input.ownerUserId })
      .returning();
    const tenant = requireRow(tenantRows, "insertTenantWithOwner.tenant");

    const memberRows = await this.tx
      .insert(tenantMembers)
      .values({ tenantId: input.id, userId: input.ownerUserId, role: "owner" })
      .returning();
    const member = requireRow(memberRows, "insertTenantWithOwner.member");

    return { tenant, member };
  }
}
