/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现 Director 主会话 turn 与显式阶段推进共享的 Valkey 可续租协调租约。
 */

import { createUuidV7, UuidSchema } from "@narrative-maestro/shared";
import type { UUIDv7 } from "@narrative-maestro/shared";

import type { ValkeyClient } from "../adapters/valkey/client.ts";
import type { ConversationId, TenantId } from "../context.ts";

export const DIRECTOR_MAIN_TURN_LEASE_TTL_MS = 30_000;
export const DIRECTOR_MAIN_TURN_LEASE_RENEW_INTERVAL_MS = 10_000;

const RENEW_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0
`.trim();

const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`.trim();

const IS_OWNER_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return 1
end
return 0
`.trim();

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface DirectorMainTurnLease {
  readonly tenantId: TenantId;
  readonly conversationId: ConversationId;
  readonly key: string;
  readonly ownerToken: UUIDv7;
  /** acquire 成功时的连接代次；连接中断后旧 handle 永久失效。 */
  readonly connectionEpoch: number;
}

export type AcquireDirectorMainTurnLeaseResult =
  { readonly acquired: true; readonly lease: DirectorMainTurnLease } | { readonly acquired: false };

export type DirectorLeaseRenewalOutcome =
  | { readonly kind: "stopped" }
  | { readonly kind: "owner_lost" }
  | { readonly kind: "dependency_unavailable"; readonly error: Error };

export interface DirectorLeaseRenewalSupervisor {
  readonly outcome: Promise<DirectorLeaseRenewalOutcome>;
  stop(): Promise<void>;
}

export interface DirectorMainTurnLeaseService {
  acquire(tenantId: TenantId, conversationId: ConversationId): Promise<AcquireDirectorMainTurnLeaseResult>;
  renew(lease: Readonly<DirectorMainTurnLease>): Promise<boolean>;
  isOwner(lease: Readonly<DirectorMainTurnLease>): Promise<boolean>;
  release(lease: Readonly<DirectorMainTurnLease>): Promise<boolean>;
  startRenewal(lease: Readonly<DirectorMainTurnLease>): DirectorLeaseRenewalSupervisor;
  close(): Promise<void>;
}

export interface DirectorMainTurnLeaseServiceDeps {
  readonly client: ValkeyClient;
  readonly createOwnerToken?: () => UUIDv7;
}

export class DirectorMainTurnLeaseServiceClosedError extends Error {
  constructor() {
    super("DirectorMainTurnLeaseService 已关闭");
    this.name = "DirectorMainTurnLeaseServiceClosedError";
  }
}

export class DirectorMainTurnLeaseUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DirectorMainTurnLeaseUnavailableError";
  }
}

export class DirectorMainTurnLeaseContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectorMainTurnLeaseContractError";
  }
}

export class DirectorLeaseRenewalAlreadyStartedError extends Error {
  constructor(key: string) {
    super(`Director 主 turn 租约已存在续租监督器：${key}`);
    this.name = "DirectorLeaseRenewalAlreadyStartedError";
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function requireUuid(value: string, field: "tenantId" | "conversationId"): void {
  if (!UuidSchema.safeParse(value).success) {
    throw new DirectorMainTurnLeaseContractError(`${field} 必须是 UUID`);
  }
}

function requireOwnerToken(value: string): asserts value is UUIDv7 {
  if (!UUID_V7_PATTERN.test(value)) {
    throw new DirectorMainTurnLeaseContractError("owner token 必须是 UUIDv7");
  }
}

function scriptBoolean(reply: unknown, operation: "renew" | "isOwner" | "release"): boolean {
  if (reply === 1 || reply === 1n) return true;
  if (reply === 0 || reply === 0n) return false;
  throw new DirectorMainTurnLeaseContractError(`${operation} Lua 返回值必须是 0 或 1`);
}

/** 连接状态可能在任意 await 期间变化，必须逐次读取而非依赖先前的控制流收窄。 */
function isValkeyReady(client: ValkeyClient): boolean {
  return client.isReady;
}

export function directorMainTurnLeaseKey(tenantId: TenantId, conversationId: ConversationId): string {
  requireUuid(tenantId, "tenantId");
  requireUuid(conversationId, "conversationId");
  return `nm:v1:lease:director-main:${tenantId}:${conversationId}`;
}

/**
 * 本租约只协调当前 holder 与续租生命周期；owner token 不是 fencing token，最终写入仍由 PG anchor/status CAS 决定。
 */
export function createDirectorMainTurnLeaseService(
  deps: Readonly<DirectorMainTurnLeaseServiceDeps>
): DirectorMainTurnLeaseService {
  const createOwnerToken = deps.createOwnerToken ?? createUuidV7;
  const activeRenewals = new Map<string, DirectorLeaseRenewalSupervisor>();
  const inFlightRenewals = new Set<Promise<void>>();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const assertOpen = (): void => {
    if (closed) throw new DirectorMainTurnLeaseServiceClosedError();
  };
  const assertLeaseConnection = (lease: Readonly<DirectorMainTurnLease>): void => {
    if (!deps.client.isReady || deps.client.connectionEpoch !== lease.connectionEpoch) {
      throw new DirectorMainTurnLeaseUnavailableError("Valkey 连接代次已变化，旧 Director turn 必须停止");
    }
  };
  const evalOwnerScript = async (
    operation: "renew" | "isOwner" | "release",
    script: string,
    lease: Readonly<DirectorMainTurnLease>,
    args: readonly string[] = []
  ): Promise<boolean> => {
    let reply: unknown;
    try {
      reply = await deps.client.eval(script, [lease.key], [lease.ownerToken, ...args]);
    } catch (cause) {
      throw new DirectorMainTurnLeaseUnavailableError(
        `Director main turn Valkey ${operation} 命令失败`,
        cause
      );
    }
    return scriptBoolean(reply, operation);
  };

  const service: DirectorMainTurnLeaseService = {
    acquire: async (tenantId, conversationId) => {
      assertOpen();
      if (!isValkeyReady(deps.client)) {
        throw new DirectorMainTurnLeaseUnavailableError("Valkey 当前不可用，拒绝 acquire");
      }
      const key = directorMainTurnLeaseKey(tenantId, conversationId);
      const ownerToken = createOwnerToken();
      requireOwnerToken(ownerToken);
      const connectionEpoch = deps.client.connectionEpoch;
      let acquired: boolean;
      try {
        acquired = await deps.client.setNxPx(key, ownerToken, DIRECTOR_MAIN_TURN_LEASE_TTL_MS);
      } catch (cause) {
        throw new DirectorMainTurnLeaseUnavailableError("Director main turn Valkey acquire 命令失败", cause);
      }
      if (!acquired) return { acquired: false };
      const lease: DirectorMainTurnLease = {
        tenantId,
        conversationId,
        key,
        ownerToken,
        connectionEpoch
      };
      if (!isValkeyReady(deps.client) || deps.client.connectionEpoch !== connectionEpoch) {
        try {
          await evalOwnerScript("release", RELEASE_SCRIPT, lease);
        } catch {
          // 连接仍不可用时只能依赖 TTL；若已恢复，owner-token CAS 会立即清掉本次刚取得的孤儿租约。
        }
        throw new DirectorMainTurnLeaseUnavailableError("acquire 完成期间 Valkey 连接代次发生变化");
      }
      return {
        acquired: true,
        lease
      };
    },
    renew: async (lease) => {
      assertOpen();
      assertLeaseConnection(lease);
      return evalOwnerScript("renew", RENEW_SCRIPT, lease, [String(DIRECTOR_MAIN_TURN_LEASE_TTL_MS)]);
    },
    isOwner: async (lease) => {
      assertOpen();
      assertLeaseConnection(lease);
      return evalOwnerScript("isOwner", IS_OWNER_SCRIPT, lease);
    },
    release: (lease) => evalOwnerScript("release", RELEASE_SCRIPT, lease),
    startRenewal: (lease) => {
      assertOpen();
      assertLeaseConnection(lease);
      const renewalId = `${lease.key}\u0000${lease.ownerToken}`;
      if (activeRenewals.has(renewalId)) {
        throw new DirectorLeaseRenewalAlreadyStartedError(lease.key);
      }

      let resolveOutcome: (outcome: DirectorLeaseRenewalOutcome) => void = () => undefined;
      const outcome = new Promise<DirectorLeaseRenewalOutcome>((resolve) => {
        resolveOutcome = resolve;
      });
      let active = true;
      let timer: NodeJS.Timeout | undefined;
      let inFlight: Promise<void> | undefined;
      let unsubscribe = (): void => undefined;
      const isActive = (): boolean => active;
      const finish = (result: DirectorLeaseRenewalOutcome): void => {
        if (!active) return;
        active = false;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        unsubscribe();
        activeRenewals.delete(renewalId);
        resolveOutcome(result);
      };
      const schedule = (): void => {
        if (!active) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (!active) return;
          const current = (async (): Promise<void> => {
            try {
              const owned = await service.renew(lease);
              if (!isActive()) return;
              if (!owned) finish({ kind: "owner_lost" });
              else schedule();
            } catch (error) {
              if (isActive()) finish({ kind: "dependency_unavailable", error: toError(error) });
            }
          })();
          inFlight = current;
          inFlightRenewals.add(current);
          void current.then(() => {
            if (inFlight === current) inFlight = undefined;
            inFlightRenewals.delete(current);
          });
        }, DIRECTOR_MAIN_TURN_LEASE_RENEW_INTERVAL_MS);
        timer.unref();
      };

      const supervisor: DirectorLeaseRenewalSupervisor = {
        outcome,
        stop: async () => {
          finish({ kind: "stopped" });
          if (inFlight !== undefined) await inFlight;
        }
      };
      activeRenewals.set(renewalId, supervisor);
      unsubscribe = deps.client.subscribeUnavailable((error) => {
        finish({ kind: "dependency_unavailable", error });
      });
      if (!isActive()) unsubscribe();
      if (
        isActive() &&
        (!isValkeyReady(deps.client) || deps.client.connectionEpoch !== lease.connectionEpoch)
      ) {
        finish({
          kind: "dependency_unavailable",
          error: new DirectorMainTurnLeaseUnavailableError("建立续租监督器时 Valkey 连接代次已变化")
        });
      }
      schedule();
      return supervisor;
    },
    close: () => {
      closePromise ??= (async () => {
        closed = true;
        await Promise.all([...activeRenewals.values()].map(async (supervisor) => supervisor.stop()));
        await Promise.all([...inFlightRenewals]);
      })();
      return closePromise;
    }
  };
  return service;
}
