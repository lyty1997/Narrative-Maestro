/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现 Writer 章节流式生成的 Valkey 短租约与不可重入续租生命周期。
 */

import { createUuidV7, UuidSchema } from "@narrative-maestro/shared";
import type { UUIDv7 } from "@narrative-maestro/shared";

import type { ChapterId, TenantId } from "../context.ts";
import type { ValkeyClient } from "../adapters/valkey/client.ts";

export const CHAPTER_STREAM_LEASE_TTL_MS = 30_000;
export const CHAPTER_STREAM_LEASE_RENEW_INTERVAL_MS = 10_000;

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

export interface ChapterStreamLease {
  readonly tenantId: TenantId;
  readonly chapterId: ChapterId;
  readonly key: string;
  readonly ownerToken: UUIDv7;
  /** acquire 成功时的连接代次；断线后旧 lease 永久失效，即使底层随后重连。 */
  readonly connectionEpoch: number;
}

export type AcquireChapterStreamLeaseResult =
  { readonly acquired: true; readonly lease: ChapterStreamLease } | { readonly acquired: false };

export type LeaseRenewalOutcome =
  | { readonly kind: "stopped" }
  | { readonly kind: "owner_lost" }
  | { readonly kind: "dependency_unavailable"; readonly error: Error };

export interface LeaseRenewalSupervisor {
  readonly outcome: Promise<LeaseRenewalOutcome>;
  stop(): Promise<void>;
}

export interface ChapterStreamLeaseService {
  acquire(tenantId: TenantId, chapterId: ChapterId): Promise<AcquireChapterStreamLeaseResult>;
  renew(lease: Readonly<ChapterStreamLease>): Promise<boolean>;
  isOwner(lease: Readonly<ChapterStreamLease>): Promise<boolean>;
  release(lease: Readonly<ChapterStreamLease>): Promise<boolean>;
  startRenewal(
    lease: Readonly<ChapterStreamLease>,
    renewFence?: () => Promise<boolean>
  ): LeaseRenewalSupervisor;
  close(): Promise<void>;
}

export interface ChapterStreamLeaseServiceDeps {
  readonly client: ValkeyClient;
  /** 使用写作任务 ID 作为资源键，与正式章节流的租约隔离。 */
  readonly purpose?: "writer-proposal";
  readonly createOwnerToken?: () => UUIDv7;
}

export class ChapterStreamLeaseServiceClosedError extends Error {
  constructor() {
    super("ChapterStreamLeaseService 已关闭");
    this.name = "ChapterStreamLeaseServiceClosedError";
  }
}

export class ChapterStreamLeaseUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChapterStreamLeaseUnavailableError";
  }
}

export class ChapterStreamLeaseContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChapterStreamLeaseContractError";
  }
}

export class LeaseRenewalAlreadyStartedError extends Error {
  constructor(key: string) {
    super(`租约已存在续租监督器：${key}`);
    this.name = "LeaseRenewalAlreadyStartedError";
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function requireUuid(value: string, field: "tenantId" | "chapterId"): void {
  if (!UuidSchema.safeParse(value).success) {
    throw new ChapterStreamLeaseContractError(`${field} 必须是 UUID`);
  }
}

function requireOwnerToken(value: string): asserts value is UUIDv7 {
  if (!UUID_V7_PATTERN.test(value)) {
    throw new ChapterStreamLeaseContractError("owner token 必须是 UUIDv7");
  }
}

function scriptBoolean(reply: unknown, operation: "renew" | "isOwner" | "release"): boolean {
  if (reply === 1 || reply === 1n) return true;
  if (reply === 0 || reply === 0n) return false;
  throw new ChapterStreamLeaseContractError(`${operation} Lua 返回值必须是 0 或 1`);
}

/** 连接状态会在任意 await 期间变化；经函数逐次读取，禁止把先前快照跨异步复用。 */
function isValkeyReady(client: ValkeyClient): boolean {
  return client.isReady;
}

export function chapterStreamLeaseKey(
  tenantId: TenantId,
  chapterId: ChapterId,
  purpose: "writer-proposal" | "chapter-stream" = "chapter-stream"
): string {
  requireUuid(tenantId, "tenantId");
  requireUuid(chapterId, "chapterId");
  return `nm:v1:lease:${purpose}:${tenantId}:${chapterId}`;
}

/**
 * owner token 只做 Valkey CAS。连接代次变化会让旧 handle fail-closed；最终防迟到覆盖仍由 #101 的
 * PG revision CAS 与 Gitea expected-base 承担，不能把本服务误当 fencing lock。
 */
export function createChapterStreamLeaseService(
  deps: Readonly<ChapterStreamLeaseServiceDeps>
): ChapterStreamLeaseService {
  const createOwnerToken = deps.createOwnerToken ?? createUuidV7;
  const activeRenewals = new Map<string, LeaseRenewalSupervisor>();
  const inFlightRenewals = new Set<Promise<void>>();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const assertOpen = (): void => {
    if (closed) throw new ChapterStreamLeaseServiceClosedError();
  };

  const assertLeaseConnection = (lease: Readonly<ChapterStreamLease>): void => {
    if (!deps.client.isReady || deps.client.connectionEpoch !== lease.connectionEpoch) {
      throw new ChapterStreamLeaseUnavailableError("Valkey 连接代次已变化，旧租约任务必须停止");
    }
  };

  const evalOwnerScript = async (
    operation: "renew" | "isOwner" | "release",
    script: string,
    lease: Readonly<ChapterStreamLease>,
    args: readonly string[] = []
  ): Promise<boolean> => {
    const reply = await deps.client.eval(script, [lease.key], [lease.ownerToken, ...args]);
    return scriptBoolean(reply, operation);
  };

  const service: ChapterStreamLeaseService = {
    acquire: async (tenantId, chapterId) => {
      assertOpen();
      if (!isValkeyReady(deps.client)) {
        throw new ChapterStreamLeaseUnavailableError("Valkey 当前不可用，拒绝 acquire");
      }
      const key = chapterStreamLeaseKey(tenantId, chapterId, deps.purpose);
      const ownerToken = createOwnerToken();
      requireOwnerToken(ownerToken);
      const connectionEpoch = deps.client.connectionEpoch;
      const acquired = await deps.client.setNxPx(key, ownerToken, CHAPTER_STREAM_LEASE_TTL_MS);
      if (!acquired) return { acquired: false };
      // SET 回包与 handle 交付之间若发生断线，不能把随后重连的连接误当原租约仍可信；key 留给 TTL 回收。
      if (!isValkeyReady(deps.client) || deps.client.connectionEpoch !== connectionEpoch) {
        throw new ChapterStreamLeaseUnavailableError("acquire 完成期间 Valkey 连接代次发生变化");
      }
      return {
        acquired: true,
        lease: { tenantId, chapterId, key, ownerToken, connectionEpoch }
      };
    },
    renew: async (lease) => {
      assertOpen();
      assertLeaseConnection(lease);
      return evalOwnerScript("renew", RENEW_SCRIPT, lease, [String(CHAPTER_STREAM_LEASE_TTL_MS)]);
    },
    isOwner: async (lease) => {
      assertOpen();
      assertLeaseConnection(lease);
      const owned = await evalOwnerScript("isOwner", IS_OWNER_SCRIPT, lease);
      assertLeaseConnection(lease);
      return owned;
    },
    release: async (lease) => {
      // release 的 compare-and-DEL 即使在 service 收尾或重连后也安全：只可能删自己的 token，不会误删后来持有者。
      return evalOwnerScript("release", RELEASE_SCRIPT, lease);
    },
    startRenewal: (lease, renewFence) => {
      assertOpen();
      assertLeaseConnection(lease);
      const renewalId = `${lease.key}\u0000${lease.ownerToken}`;
      if (activeRenewals.has(renewalId)) {
        throw new LeaseRenewalAlreadyStartedError(lease.key);
      }

      let resolveOutcome: (outcome: LeaseRenewalOutcome) => void = () => {
        /* Promise 构造时立即替换。 */
      };
      const outcome = new Promise<LeaseRenewalOutcome>((resolve) => {
        resolveOutcome = resolve;
      });
      let active = true;
      let timer: NodeJS.Timeout | undefined;
      let inFlight: Promise<void> | undefined;
      let unsubscribe = (): void => {
        /* 订阅建立前占位。 */
      };
      const isActive = (): boolean => active;

      const finish = (result: LeaseRenewalOutcome): void => {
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
              const owned =
                (await service.renew(lease)) && isActive() && (!renewFence || (await renewFence()));
              if (!isActive()) return;
              if (!owned) {
                finish({ kind: "owner_lost" });
                return;
              }
              // 下一次只在本次命令 settle 后安排，故慢命令不会与下一轮重入。
              schedule();
            } catch (error) {
              if (isActive()) finish({ kind: "dependency_unavailable", error: toError(error) });
            }
          })();
          inFlight = current;
          inFlightRenewals.add(current);
          // current 内部已把所有失败收敛到 outcome；这里仅维护资源追踪集合，不产生裸后台 Promise。
          void current.then(() => {
            if (inFlight === current) inFlight = undefined;
            inFlightRenewals.delete(current);
          });
        }, CHAPTER_STREAM_LEASE_RENEW_INTERVAL_MS);
        timer.unref();
      };

      const supervisor: LeaseRenewalSupervisor = {
        outcome,
        stop: async () => {
          finish({ kind: "stopped" });
          const current = inFlight;
          if (current !== undefined) await current;
        }
      };
      activeRenewals.set(renewalId, supervisor);
      unsubscribe = deps.client.subscribeUnavailable((error) => {
        finish({ kind: "dependency_unavailable", error });
      });
      // subscribeUnavailable 可同步通知既有 outage；此时 finish 已发生，须立即清掉刚返回的订阅句柄。
      if (!isActive()) unsubscribe();
      if (isActive() && (!deps.client.isReady || deps.client.connectionEpoch !== lease.connectionEpoch)) {
        finish({
          kind: "dependency_unavailable",
          error: new ChapterStreamLeaseUnavailableError("建立续租监督器时 Valkey 连接代次已变化")
        });
      }
      schedule();
      return supervisor;
    },
    close: () => {
      closePromise ??= (async () => {
        closed = true;
        const supervisors = [...activeRenewals.values()];
        await Promise.all(supervisors.map(async (supervisor) => supervisor.stop()));
        await Promise.all([...inFlightRenewals]);
      })();
      return closePromise;
    }
  };

  return service;
}
