/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现认证的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * AuthRepository 的 PG 实现（方案甲）。跑在 withSystemTransaction（system_role，BYPASSRLS）——
 * sessions / users 是全局无 RLS 表，登录期还没 tenantId。Drizzle 带类型查询，schema 镜像见 db/schema.ts。
 */
import { createHash } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { authenticateOrigin } from "./origin-credentials.ts";
import type { OriginInput } from "../../services/origin-auth.ts";
import {
  verifyAuthor,
  type AuthorBinding,
  type AuthorInput,
  type SetupOwner,
  type SetupStatus
} from "../../services/web-author.ts";
import { UuidSchema } from "@narrative-maestro/shared";

import { sessions, tenantMembers, tenants, users } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { UserRecord } from "../../domain/records.ts";
import type { AuthRepository, SessionInsert, SessionUserWithTenant, UserUpsert } from "../auth-repository.ts";

// 跨机入口已在 AuthService 把浏览器会话换成内部键。原站只接收原令牌，
// 即使输入长得像 os: 摘要，也不能用它直接匹配持久化键。
function loginDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function sessionKey(token: string): string {
  return token.startsWith("wb:") ? token : "os:" + loginDigest(token);
}

export class PgAuthRepository implements AuthRepository {
  constructor(private readonly tx: DbTransaction) {}

  authenticateOrigin(input: OriginInput, newUser: UserUpsert["id"], newSpace: string, admin?: string) {
    return authenticateOrigin(this.tx, input, newUser, newSpace, admin);
  }

  async authorSetup(
    { tenant, account }: SetupOwner,
    issue?: { prior: string | null; digest: string }
  ): Promise<SetupStatus | null> {
    const result = issue
      ? await this.tx.execute(sql`SELECT version_id,deadline, false AS expired, false AS configured
          FROM public.issue_author_setup(${tenant}::uuid,${account}::uuid,${issue.prior}::uuid,${issue.digest})`)
      : await this.tx.execute(sql`SELECT a.setup_version AS version_id,a.setup_until AS deadline,
            a.setup_until<=clock_timestamp() AS expired,a.password_digest IS NOT NULL AS configured
          FROM public.tenant_members m JOIN public.tenants t ON t.id=m.tenant_id
          LEFT JOIN public.web_author_credentials a USING(tenant_id,user_id)
          WHERE m.tenant_id=${tenant}::uuid AND m.user_id=${account}::uuid AND m.role='owner' AND t.owner_user_id=m.user_id`);
    const row = result[0];
    if (!row) return null;
    if (row["version_id"] === null)
      return { state: row["configured"] ? "configured" : "unset", version: null, expires_at: null };
    return {
      state: row["expired"] ? "expired" : "pending",
      version: UuidSchema.parse(row["version_id"]),
      expires_at: new Date(String(row["deadline"])).toISOString()
    };
  }

  async verifyWebAuthor(binding: AuthorBinding, input: AuthorInput) {
    const { tenant, account, device, fingerprint } = binding;
    const owner = sql`EXISTS(SELECT FROM public.cli_web_owner(${device}::uuid,${fingerprint}) AS o
        WHERE o.tenant_id=a.tenant_id AND o.user_id=a.user_id)`;
    const rows = await this.tx
      .execute(sql`SELECT a.setup_digest,a.salt,a.password_digest FROM public.web_author_credentials a
       JOIN public.users u ON u.id=a.user_id JOIN public.tenant_members m USING(tenant_id,user_id)
       WHERE a.tenant_id=${tenant}::uuid AND a.user_id=${account}::uuid AND u.email=${input.email}
       AND m.role='owner' AND ${owner} FOR UPDATE OF a FOR SHARE OF m,u`);
    const row = rows[0];
    const proof = await verifyAuthor(
      input,
      row
        ? {
            setup: row["setup_digest"] as string | null,
            salt: row["salt"] as string | null,
            digest: row["password_digest"] as string | null
          }
        : undefined
    );
    if (!proof) return null;
    if (input.setup_code !== undefined) {
      const updated = await this.tx.execute(sql`UPDATE public.web_author_credentials AS a
          SET setup_digest=NULL,setup_until=NULL,setup_version=NULL,salt=${proof.salt},password_digest=${proof.digest},algorithm='argon2id-v19-m19456-t2-p1'
          WHERE tenant_id=${tenant}::uuid AND user_id=${account}::uuid AND setup_until>clock_timestamp() AND ${owner}
          RETURNING user_id`);
      if (updated.length !== 1) return null;
    } else if (
      !(
        await this.tx.execute(
          sql`SELECT FROM public.cli_web_owner(${device}::uuid,${fingerprint}) WHERE tenant_id=${tenant}::uuid AND user_id=${account}::uuid`
        )
      ).length
    )
      return null;
    return UuidSchema.parse(account);
  }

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
      sessionToken: sessionKey(input.sessionToken),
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
      .select({ user: users, tenant: tenants, expires: sessions.expires })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .leftJoin(tenantMembers, and(eq(tenantMembers.userId, users.id), eq(tenantMembers.role, "owner")))
      .leftJoin(tenants, eq(tenants.id, tenantMembers.tenantId))
      .where(
        and(
          eq(sessions.sessionToken, sessionKey(sessionToken)),
          gt(sessions.expires, now),
          sessionToken.startsWith("or.")
            ? sql`EXISTS (SELECT 1 FROM public.origin_credentials oc
              WHERE oc.user_id=${users.id} AND oc.owner_space=${tenants.id}
              AND ${tenants.ownerUserId}=${users.id})`
            : undefined
        )
      )
      .limit(1);
    const row = rows[0];
    if (row === undefined) {
      return null; // session 无效 / 已过期 / user 已删 → 顶层 null（401 语义）
    }
    return { user: row.user, tenant: row.tenant, expires: row.expires };
  }

  async deleteSession(sessionToken: string): Promise<void> {
    await this.tx.delete(sessions).where(eq(sessions.sessionToken, sessionKey(sessionToken)));
    await this.tx.execute(sql`SELECT public.cli_revoke_login(${loginDigest(sessionToken)})`);
  }
}
