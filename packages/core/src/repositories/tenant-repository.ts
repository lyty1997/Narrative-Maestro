/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义租户仓储接口与数据访问契约。
 */

/**
 * TenantRepository 边界——服务 AuthService.ensureDefaultTenant（§8.4）。
 * 默认 tenant bootstrap 必须数据库幂等（user 维度短事务锁），不走 HTTP Idempotency-Key。
 */
import type { TenantId, UserId } from "../context.ts";
import type { TenantMemberRecord, TenantRecord } from "../domain/records.ts";

export interface TenantInsert {
  id: TenantId;
  name: string;
  ownerUserId: UserId;
}

export interface TenantRepository {
  // 查当前 user 的 owner membership 对应 tenant；不存在返回 null。
  findOwnerTenantByUser(userId: UserId): Promise<TenantRecord | null>;
  // 同事务创建 tenants + tenant_members(role=owner)。
  insertTenantWithOwner(input: TenantInsert): Promise<{ tenant: TenantRecord; member: TenantMemberRecord }>;
}
