/**
 * AuthService facade（§8.4）。ensureDefaultTenant 不走 HTTP Idempotency-Key，但必须数据库幂等
 * （user 维度短事务锁，避免并发首次登录创建两个 tenant）。
 */
import type { TenantContext } from "../context.ts";

// 来自 Auth.js session 的已认证用户（service 只消费登录后的 user，不管认证生命周期）。
export interface AuthUser {
  id: string;
  name: string | null;
  email: string;
}

export interface AuthService {
  // 已有 owner membership → 返回该 tenant 的 ctx；否则创建 tenants + tenant_members(owner) 再返回。
  ensureDefaultTenant(user: AuthUser): Promise<TenantContext>;
}
