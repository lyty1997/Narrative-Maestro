/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现认证服务流程及其业务不变量。
 */

/**
 * AuthService facade（方案甲，§8.4 + m1-api-contract §1.3a）——后端自管 session 的编排层。
 *
 * 全部走 withSystemTransaction：sessions / users / tenants 都是系统池表（全局无 RLS），登录期还没 tenantId。
 * ensureDefaultTenant 不走 HTTP Idempotency-Key，但必须数据库幂等——并发首次登录靠唯一索引
 * tenant_members(user_id) WHERE role='owner' 兜底（即契约所称「等价机制」，无需 advisory lock）。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  webSessionKey,
  type AuthorBinding,
  type AuthorInput,
  type SetupOwner,
  type SetupStatus
} from "./web-author.ts";

import { createUuidV7 } from "@narrative-maestro/shared";

import type { UserId } from "../context.ts";
import type { WithSystemTransaction } from "../db/transaction.ts";
import type { TenantRecord, UserRecord } from "../domain/records.ts";
import { isUniqueViolation } from "../repositories/pg/errors.ts";
import type { OriginInput } from "./origin-auth.ts";
import { ExpiredInvitation } from "../repositories/pg/origin-credentials.ts";

// 已认证用户的最小信息（ensureDefaultTenant 只需 id/name/email 算默认 tenant 名）。
export interface AuthUser {
  id: UserId;
  name: string | null;
  email: string;
}

// startSession 产出：apps/api 据此下发 session cookie（值=sessionToken，过期由 expires 推）。
export interface AuthSession {
  sessionToken: string;
  userId: UserId;
  expires: Date;
}

// resolveSession 产出：auth-boundary 据此把 user + tenant 挂到请求上下文（TenantContext 由 tenant 派生，/auth/me 用 tenant 名/plan）。
export interface ResolvedSession {
  user: UserRecord;
  tenant: TenantRecord;
  // 仅供写作机在异步核验后同步裁决本次跨机登录的原期限。不能替代重新查库。
  readonly webSessionCurrent?: () => boolean;
}

export interface AuthService {
  startOriginSession?(input: OriginInput, admin?: string): Promise<AuthSession | null>;
  authorSetup?(
    owner: SetupOwner,
    prior?: string | null
  ): Promise<(SetupStatus & { setup_code?: string }) | null>;
  startWebSession?(binding: AuthorBinding, input: AuthorInput): Promise<AuthSession | null>;
  // §8.4：保证 user 至少有一个 owner tenant，返回其 owner TenantRecord（TenantContext 由 {id, ownerUserId} 派生）；并发幂等靠唯一索引兜底。
  ensureDefaultTenant(user: AuthUser): Promise<TenantRecord>;
  // dev-login：凭证已由 apps/api 校验，这里 upsert user + 建 session，返回 token。
  startSession(input: { email: string; name: string | null }): Promise<AuthSession>;
  // auth-boundary：cookie 里的 token → 有效 session 的 user → ensureDefaultTenant；无效/过期/无 user → null。
  resolveSession(sessionToken: string): Promise<ResolvedSession | null>;
  // logout：删 session 行（幂等——行不存在也不报错）。
  endSession(sessionToken: string): Promise<void>;
}

export interface AuthServiceDeps {
  readonly withSystemTransaction: WithSystemTransaction;
  readonly sessionTtlMs: number;
  // 可注入以便测试确定化；缺省用 node:crypto / new Date。
  readonly generateSessionToken?: () => string;
  readonly now?: () => Date;
}

// 默认 session token：32 字节随机 → base64url（高熵不透明串）。
function defaultSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

// 默认 tenant 名（§1.3a）：优先 {name}的工作区，否则 {email local-part}的工作区。
function defaultTenantName(user: AuthUser): string {
  const name = user.name?.trim();
  if (name !== undefined && name.length > 0) {
    return `${name}的工作区`;
  }
  const local = user.email.split("@")[0];
  return `${local !== undefined && local.length > 0 ? local : user.email}的工作区`;
}

export function createAuthService(deps: Readonly<AuthServiceDeps>): AuthService {
  const genToken = deps.generateSessionToken ?? defaultSessionToken;
  const now = deps.now ?? ((): Date => new Date());

  const ensureDefaultTenant = async (user: AuthUser): Promise<TenantRecord> => {
    const existing = await deps.withSystemTransaction((sys) => sys.tenants.findOwnerTenantByUser(user.id));
    if (existing !== null) {
      return existing;
    }
    try {
      const { tenant } = await deps.withSystemTransaction((sys) =>
        sys.tenants.insertTenantWithOwner({
          id: createUuidV7(),
          name: defaultTenantName(user),
          ownerUserId: user.id
        })
      );
      return tenant;
    } catch (err) {
      // 并发首次登录：唯一索引兜底 → 另一请求已建 → 重查返回（事务已回滚，无孤儿 tenant）。
      if (isUniqueViolation(err, "tenant_members_one_owner_per_user_idx")) {
        const again = await deps.withSystemTransaction((sys) => sys.tenants.findOwnerTenantByUser(user.id));
        if (again !== null) {
          return again;
        }
      }
      throw err;
    }
  };

  return {
    ensureDefaultTenant,
    async startOriginSession(input, admin) {
      try {
        return await deps.withSystemTransaction(async (sys) => {
          if (!sys.auth.authenticateOrigin) throw Error("原站登录不可用");
          const space = createUuidV7();
          const userId = await sys.auth.authenticateOrigin(input, createUuidV7(), space, admin);
          if (!userId) return null;
          if ("invite_code" in input) {
            await sys.tenants.insertTenantWithOwner({
              id: space,
              ownerUserId: userId,
              name: defaultTenantName({ id: userId, email: input.email, name: null })
            });
          }
          const sessionToken = "or." + defaultSessionToken();
          const expires = new Date(now().getTime() + deps.sessionTtlMs);
          await sys.auth.createSession({ sessionToken, userId, expires });
          return { sessionToken, userId, expires };
        });
      } catch (err) {
        if (err instanceof ExpiredInvitation) return null;
        throw err;
      }
    },
    async authorSetup(owner, prior) {
      // undefined 表示只读，null 只允许首次签发。事务提交后才能交付一次性明文。
      const code = prior === undefined ? undefined : randomBytes(16).toString("base64url");
      const row = await deps.withSystemTransaction(async (sys) => {
        if (!sys.auth.authorSetup) throw Error("账号管理不可用");
        return sys.auth.authorSetup(
          owner,
          prior !== undefined && code
            ? { prior, digest: createHash("sha256").update(code, "ascii").digest("hex") }
            : undefined
        );
      });
      return row && code ? { ...row, setup_code: code } : row;
    },

    async startSession(input) {
      const user = await deps.withSystemTransaction((sys) =>
        sys.auth.upsertUserByEmail({ id: createUuidV7(), email: input.email, name: input.name })
      );
      // 默认 tenant bootstrap 放在登录一次（#12）：把此前每个 /api/v1 请求都跑的 ensureDefaultTenant
      // 前移到这里，之后 resolveSession 的单 join 稳态命中 tenant，热路径省一个系统池事务。
      // 注意：这是独立事务（非与 upsert/createSession 合并）——ensureDefaultTenant 的并发幂等依赖唯一
      // 冲突后在「新事务」里重查（PG 里插入失败会 abort 当前事务），合并会破坏该不变量。
      await ensureDefaultTenant({ id: user.id, name: user.name, email: user.email });
      const sessionToken = genToken();
      const expires = new Date(now().getTime() + deps.sessionTtlMs);
      await deps.withSystemTransaction((sys) =>
        sys.auth.createSession({ sessionToken, userId: user.id, expires })
      );
      return { sessionToken, userId: user.id, expires };
    },

    async startWebSession(binding, input) {
      return deps.withSystemTransaction(async (sys) => {
        if (!sys.auth.verifyWebAuthor) throw Error("作者登录不可用");
        const userId = await sys.auth.verifyWebAuthor(binding, input);
        if (!userId) return null;
        const sessionToken = "wm." + defaultSessionToken();
        const expires = new Date(now().getTime() + deps.sessionTtlMs);
        await sys.auth.createSession({ sessionToken: webSessionKey(sessionToken), userId, expires });
        return { sessionToken, userId, expires };
      });
    },

    async resolveSession(sessionToken) {
      if (sessionToken.startsWith("wb:") || sessionToken.startsWith("os:")) return null;
      // 单 join 一次取回 user + owner tenant（稳态 1 个系统池事务）。
      const resolution = await deps.withSystemTransaction((sys) =>
        sys.auth.findSessionUserWithOwnerTenant(webSessionKey(sessionToken), now())
      );
      if (resolution === null) {
        return null; // session 无效 / 过期 / user 已删
      }
      // 稳态：登录时已 bootstrap，join 直接带回 tenant，无需第二个事务。
      if (resolution.tenant !== null) {
        if (sessionToken.startsWith("wm.")) {
          const deadline = resolution.expires.getTime();
          const webSessionCurrent = () => now().getTime() < deadline;
          if (!webSessionCurrent()) return null;
          return { user: resolution.user, tenant: resolution.tenant, webSessionCurrent };
        }
        return { user: resolution.user, tenant: resolution.tenant };
      }
      if (sessionToken.startsWith("wm.") || sessionToken.startsWith("or.")) return null;
      // 自愈兜底：session 有效但用户尚无 owner tenant（登录前建的老 session / bootstrap 漏跑）
      // → 退回补建，避免把用户锁在 401 之外（不埋雷：暴露并修复缺口，而非静默失败）。
      const tenant = await ensureDefaultTenant({
        id: resolution.user.id,
        name: resolution.user.name,
        email: resolution.user.email
      });
      return { user: resolution.user, tenant };
    },

    endSession(sessionToken) {
      if (sessionToken.startsWith("wb:") || sessionToken.startsWith("os:")) return Promise.resolve();
      return deps.withSystemTransaction((sys) => sys.auth.deleteSession(webSessionKey(sessionToken)));
    }
  };
}
