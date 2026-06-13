/**
 * AuthRepository 的 PG 实现（方案甲）。跑在 withSystemTransaction（system_role，BYPASSRLS）——
 * sessions / users 是全局无 RLS 表，登录期还没 tenantId。Drizzle 带类型查询，schema 镜像见 db/schema.ts。
 */
import { and, eq, gt } from "drizzle-orm";

import { sessions, users } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { UserRecord } from "../../domain/records.ts";
import type { AuthRepository, SessionInsert, UserUpsert } from "../auth-repository.ts";
import { requireRow } from "./mappers.ts";

export class PgAuthRepository implements AuthRepository {
  constructor(private readonly tx: DbTransaction) {}

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const rows = await this.tx.select().from(users).where(eq(users.email, email)).limit(1);
    return rows[0] ?? null;
  }

  async upsertUserByEmail(input: UserUpsert): Promise<UserRecord> {
    // 先查后插：email 唯一。dev-login 用，dev 单账号并发可忽略；已存在不覆盖 name（只认 email 身份）。
    const existing = await this.findUserByEmail(input.email);
    if (existing !== null) {
      return existing;
    }
    const rows = await this.tx
      .insert(users)
      .values({ id: input.id, email: input.email, name: input.name })
      .returning();
    return requireRow(rows, "upsertUserByEmail");
  }

  async createSession(input: SessionInsert): Promise<void> {
    await this.tx.insert(sessions).values({
      sessionToken: input.sessionToken,
      userId: input.userId,
      expires: input.expires
    });
  }

  async findSessionUser(sessionToken: string, now: Date): Promise<UserRecord | null> {
    // join sessions → users，只取未过期（expires > now）那条；显式列投影成扁平 UserRecord。
    const rows = await this.tx
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        emailVerified: users.emailVerified,
        image: users.image,
        timezone: users.timezone,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.sessionToken, sessionToken), gt(sessions.expires, now)))
      .limit(1);
    return rows[0] ?? null;
  }

  async deleteSession(sessionToken: string): Promise<void> {
    await this.tx.delete(sessions).where(eq(sessions.sessionToken, sessionToken));
  }
}
