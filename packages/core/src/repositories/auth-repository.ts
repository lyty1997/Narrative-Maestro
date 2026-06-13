/**
 * AuthRepository 边界（方案甲，m1-api-contract §1.3a）——`sessions` / `users` 表的系统池读写。
 *
 * 这些是 NextAuth 兼容的全局表（无 tenant_id、无 RLS）；登录期还没 tenantId，无法靠 RLS 过滤，
 * 故跑在 withSystemTransaction（system_role，BYPASSRLS）。M1 认证生命周期由后端自管：
 * dev-login 写 session，auth-boundary 每请求读 session 验有效性。
 */
import type { UserId } from "../context.ts";
import type { UserRecord } from "../domain/records.ts";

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

export interface AuthRepository {
  findUserByEmail(email: string): Promise<UserRecord | null>;
  upsertUserByEmail(input: UserUpsert): Promise<UserRecord>;
  createSession(input: SessionInsert): Promise<void>;
  // 一次 join 查「未过期 session 对应的 user」：session_token 命中且 expires > now 才返回，否则 null。
  // auth-boundary 每个 /api/v1/* 请求调用，故合成单查询省往返。
  findSessionUser(sessionToken: string, now: Date): Promise<UserRecord | null>;
  deleteSession(sessionToken: string): Promise<void>;
}
