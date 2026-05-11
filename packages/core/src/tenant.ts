import type { TenantContext, TenantId, UserId } from "./types.ts";

export interface UserRecord {
  readonly id: UserId;
  readonly email: string;
  readonly name: string | null;
  readonly timezone: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface TenantRecord {
  readonly id: TenantId;
  readonly name: string;
  readonly ownerUserId: UserId;
  readonly plan: "free";
  readonly createdAt: Date;
}

export interface TenantMemberRecord {
  readonly tenantId: TenantId;
  readonly userId: UserId;
  readonly role: "owner";
  readonly joinedAt: Date;
}

export interface TenantDirectory {
  createUser(input: {
    readonly email: string;
    readonly name?: string | null;
    readonly timezone?: string;
  }): UserRecord;

  ensureDefaultTenantForUser(userId: UserId): TenantContext;

  getTenantForUser(userId: UserId): TenantContext | null;
}
