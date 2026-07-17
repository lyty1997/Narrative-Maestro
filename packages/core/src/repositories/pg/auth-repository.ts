/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现认证的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * AuthRepository 的 PG 实现（方案甲）。跑在 withSystemTransaction（system_role，BYPASSRLS）——
 * sessions / users 是全局无 RLS 表，登录期还没 tenantId。Drizzle 带类型查询，schema 镜像见 db/schema.ts。
 */
import { and, eq, gt } from "drizzle-orm";

import { sessions, tenantMembers, tenants, users } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { UserRecord } from "../../domain/records.ts";
import type { AuthRepository, SessionInsert, SessionUserWithTenant, UserUpsert } from "../auth-repository.ts";

export class PgAuthRepository implements AuthRepository {
  constructor(private readonly tx: DbTransaction) {}

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const rows = await this.tx.select().from(users).where(eq(users.email, email)).limit(1);
    return rows[0] ?? null;
  }

  async upsertUserByEmail(input: UserUpsert): Promise<UserRecord> {
    // 先查后插：email 唯一，已存在直接返回（不覆盖 name，只认 email 身份）——常见路径不触发写。
    const existing = await this.findUserByEmail(input.email);
    if (existing !== null) {
      return existing;
    }
    // 并发首次登录兜底：两请求都查到 null 都尝试插入。用 onConflictDoNothing 让后者不抛 23505——
    // 不抛错就不会中止当前 system 事务，可在同事务内安全重查；且不覆盖既存 name（只认 email 身份）。
    const inserted = await this.tx
      .insert(users)
      .values({ id: input.id, email: input.email, name: input.name })
      .onConflictDoNothing()
      .returning();
    if (inserted[0] !== undefined) {
      return inserted[0];
    }
    // 插入被冲突跳过：并发请求已用同 email 建好行，按 email 重查取回（此时事务未中止，重查安全）。
    const again = await this.findUserByEmail(input.email);
    if (again !== null) {
      return again;
    }
    // 不应发生（DO NOTHING 跳过插入即意味着 email 已存在）；防御性抛出便于定位异常。
    throw new Error("upsertUserByEmail：插入被冲突跳过但按 email 重查无果");
  }

  async createSession(input: SessionInsert): Promise<void> {
    await this.tx.insert(sessions).values({
      sessionToken: input.sessionToken,
      userId: input.userId,
      expires: input.expires
    });
  }

  async findSessionUserWithOwnerTenant(
    sessionToken: string,
    now: Date
  ): Promise<SessionUserWithTenant | null> {
    // 单查询取回「未过期 session 的 user + 其 owner tenant」：
    //   sessions ⨝ users（INNER，user 必存在）
    //           ⟕ tenant_members ON userId 且 role='owner'（LEFT，tenant 可能尚未 bootstrap）
    //           ⟕ tenants ON tenants.id = tenant_members.tenant_id（LEFT）
    // 选整表对象（user: users / tenant: tenants）而非散列：drizzle 对 LEFT JOIN 的整表选择
    // 会把 tenant 推断为「整个对象可空」，无 owner tenant 时 row.tenant === null，narrowing 干净。
    // 唯一索引 tenant_members(user_id) WHERE role='owner' 保证 LEFT JOIN 至多一行，limit(1) 确定。
    const rows = await this.tx
      .select({ user: users, tenant: tenants })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .leftJoin(tenantMembers, and(eq(tenantMembers.userId, users.id), eq(tenantMembers.role, "owner")))
      .leftJoin(tenants, eq(tenants.id, tenantMembers.tenantId))
      .where(and(eq(sessions.sessionToken, sessionToken), gt(sessions.expires, now)))
      .limit(1);
    const row = rows[0];
    if (row === undefined) {
      return null; // session 无效 / 已过期 / user 已删 → 顶层 null（401 语义）
    }
    return { user: row.user, tenant: row.tenant };
  }

  async deleteSession(sessionToken: string): Promise<void> {
    await this.tx.delete(sessions).where(eq(sessions.sessionToken, sessionToken));
  }
}
