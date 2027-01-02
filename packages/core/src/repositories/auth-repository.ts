/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义认证仓储接口与数据访问契约。
 */

/**
 * AuthRepository 边界（方案甲，m1-api-contract §1.3a）——`sessions` / `users` 表的系统池读写。
 *
 * 这些是 NextAuth 兼容的全局表（无 tenant_id、无 RLS）；登录期还没 tenantId，无法靠 RLS 过滤，
 * 故跑在 withSystemTransaction（system_role，BYPASSRLS）。M1 认证生命周期由后端自管：
 * dev-login 写 session，auth-boundary 每请求读 session 验有效性。
 */
import type { UserId } from "../context.ts";
import type { OriginInput } from "../services/origin-auth.ts";
import type { AuthorBinding, AuthorInput, SetupOwner, SetupStatus } from "../services/web-author.ts";
import type { TenantRecord, UserRecord } from "../domain/records.ts";

// dev-login 首次：按 email upsert user（不存在则插入，存在返回现有、不覆盖 name）。
export interface UserUpsert {
  id: UserId;
  email: string;
  name: string | null;
}

export interface SessionInsert {
  sessionToken: string;
  userId: UserId;
  expires: Date;
}

// findSessionUserWithOwnerTenant 的产出：有效 session 对应的 user，及其 owner tenant（可能尚未 bootstrap → null）。
// 顶层返回 null 表示 session 本身无效（不命中 / 已过期 / user 已删）；tenant 为 null 表示 session 有效但缺 owner tenant。
export interface SessionUserWithTenant {
  user: UserRecord;
  tenant: TenantRecord | null;
  readonly expires: Date;
}

export interface AuthRepository {
  authenticateOrigin?(
    input: OriginInput,
    newUser: UserId,
    newSpace: string,
    admin?: string
  ): Promise<UserId | null>;
  authorSetup?(
    owner: SetupOwner,
    issue?: { prior: string | null; digest: string }
  ): Promise<SetupStatus | null>;
  verifyWebAuthor?(binding: AuthorBinding, input: AuthorInput): Promise<UserId | null>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  upsertUserByEmail(input: UserUpsert): Promise<UserRecord>;
  createSession(input: SessionInsert): Promise<void>;
  // 一次 join 查「未过期 session 对应的 user + 其 owner tenant」：session_token 命中且 expires > now 才返回，否则 null。
  // owner tenant 用 LEFT JOIN（尚未 bootstrap 时为 null，由 service 层自愈补建）。auth-boundary 每个 /api/v1/* 请求
  // 调用，稳态一次 join 取回 user+tenant，省掉此前 ensureDefaultTenant 的第二个系统池事务（#12）。
  findSessionUserWithOwnerTenant(sessionToken: string, now: Date): Promise<SessionUserWithTenant | null>;
  deleteSession(sessionToken: string): Promise<void>;
}
