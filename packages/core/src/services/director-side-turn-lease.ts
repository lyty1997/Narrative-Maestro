/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：监督 Director 旁路 attempt 的 owner-token 租约、连接代次与有界续租生命周期。
 */

import type { UUIDv7 } from "@narrative-maestro/shared";

import type { ValkeyClient } from "../adapters/valkey/client.ts";
import type { ConversationId, ProjectId, TenantId } from "../context.ts";

export const DIRECTOR_SIDE_TURN_LEASE_TTL_MS = 30_000;
export const DIRECTOR_SIDE_TURN_LEASE_RENEW_INTERVAL_MS = 10_000;

export interface DirectorSideTurnLease {
  readonly tenantId: TenantId;
  readonly sideThreadId: UUIDv7;
  readonly projectId: ProjectId;
  readonly conversationId: ConversationId;
  readonly taskId: UUIDv7;
  readonly ownerToken: UUIDv7;
  readonly expectedRevision: number;
  readonly hardExpiresAt: Date;
  readonly stateExpiresAt: Date;
  readonly metaKey: string;
  readonly stateKey: string;
  readonly leaseKey: string;
  readonly connectionEpoch: number;
}

export type DirectorSideLeaseRenewalOutcome =
  | { readonly kind: "stopped" }
  | { readonly kind: "owner_lost" }
  | { readonly kind: "dependency_unavailable"; readonly error: Error };

export interface DirectorSideLeaseRenewalSupervisor {
  readonly outcome: Promise<DirectorSideLeaseRenewalOutcome>;
  stop(): Promise<void>;
}

export interface DirectorSideTurnLeaseService {
  renew(lease: Readonly<DirectorSideTurnLease>): Promise<boolean>;
  isOwner(lease: Readonly<DirectorSideTurnLease>): Promise<boolean>;
  release(lease: Readonly<DirectorSideTurnLease>): Promise<boolean>;
  startRenewal(lease: Readonly<DirectorSideTurnLease>): DirectorSideLeaseRenewalSupervisor;
  close(): Promise<void>;
}

export interface DirectorSideTurnLeaseServiceDeps {
  readonly client: ValkeyClient;
}

export class DirectorSideTurnLeaseUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DirectorSideTurnLeaseUnavailableError";
  }
}

export class DirectorSideTurnLeaseClosedError extends Error {
  constructor() {
    super("DirectorSideTurnLeaseService 已关闭");
    this.name = "DirectorSideTurnLeaseClosedError";
  }
}

export class DirectorSideLeaseRenewalAlreadyStartedError extends Error {
  constructor(key: string) {
    super(`Director side turn 已存在续租监督器：${key}`);
    this.name = "DirectorSideLeaseRenewalAlreadyStartedError";
  }
}

export class DirectorSideTurnLeaseContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectorSideTurnLeaseContractError";
  }
}

const RENEW_SCRIPT = `
local meta_raw = redis.call("GET", KEYS[1])
local state_raw = redis.call("GET", KEYS[2])
if not meta_raw or not state_raw then return 0 end
local meta = cjson.decode(meta_raw)
local state = cjson.decode(state_raw)
local active = state.active_turn
if meta.status ~= "open" or active == cjson.null
  or active.owner_token ~= ARGV[1] or active.task_id ~= ARGV[2]
  or tostring(active.expected_revision) ~= ARGV[3]
  or tostring(state.revision) ~= ARGV[3]
  or redis.call("GET", KEYS[3]) ~= ARGV[1] then return 0 end
return redis.call("PEXPIRE", KEYS[3], ARGV[4])
`.trim();

const IS_OWNER_SCRIPT = `
local meta_raw = redis.call("GET", KEYS[1])
local state_raw = redis.call("GET", KEYS[2])
if not meta_raw or not state_raw then return 0 end
local meta = cjson.decode(meta_raw)
local state = cjson.decode(state_raw)
local active = state.active_turn
if meta.status ~= "open" or active == cjson.null
  or active.owner_token ~= ARGV[1] or active.task_id ~= ARGV[2]
  or tostring(active.expected_revision) ~= ARGV[3]
  or tostring(state.revision) ~= ARGV[3]
  or redis.call("GET", KEYS[3]) ~= ARGV[1] then return 0 end
return 1
`.trim();

const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`.trim();

function scriptBoolean(reply: unknown, operation: string): boolean {
  if (reply === 1 || reply === 1n) return true;
  if (reply === 0 || reply === 0n) return false;
  throw new DirectorSideTurnLeaseContractError(`${operation} Lua 返回值必须是 0 或 1`);
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export function createDirectorSideTurnLeaseService(
  deps: Readonly<DirectorSideTurnLeaseServiceDeps>
): DirectorSideTurnLeaseService {
  const supervisors = new Map<string, DirectorSideLeaseRenewalSupervisor>();
  const inFlightRenewals = new Set<Promise<void>>();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const assertOpen = (): void => {
    if (closed) throw new DirectorSideTurnLeaseClosedError();
  };
  const assertConnection = (lease: Readonly<DirectorSideTurnLease>): void => {
    if (!deps.client.isReady || deps.client.connectionEpoch !== lease.connectionEpoch) {
      throw new DirectorSideTurnLeaseUnavailableError(
        "Valkey 连接代次已变化，旧 Director side attempt 必须停止"
      );
    }
  };
  const evalOwner = async (
    operation: "renew" | "isOwner",
    script: string,
    lease: Readonly<DirectorSideTurnLease>,
    args: readonly string[] = []
  ): Promise<boolean> => {
    let reply: unknown;
    try {
      reply = await deps.client.eval(
        script,
        [lease.metaKey, lease.stateKey, lease.leaseKey],
        [lease.ownerToken, lease.taskId, String(lease.expectedRevision), ...args]
      );
    } catch (cause) {
      throw new DirectorSideTurnLeaseUnavailableError(
        `Director side turn Valkey ${operation} 命令失败`,
        cause
      );
    }
    return scriptBoolean(reply, operation);
  };

  const service: DirectorSideTurnLeaseService = {
    renew: async (lease) => {
      assertOpen();
      assertConnection(lease);
      return evalOwner("renew", RENEW_SCRIPT, lease, [String(DIRECTOR_SIDE_TURN_LEASE_TTL_MS)]);
    },
    isOwner: async (lease) => {
      assertOpen();
      assertConnection(lease);
      return evalOwner("isOwner", IS_OWNER_SCRIPT, lease);
    },
    release: async (lease) => {
      let reply: unknown;
      try {
        reply = await deps.client.eval(RELEASE_SCRIPT, [lease.leaseKey], [lease.ownerToken]);
      } catch (cause) {
        throw new DirectorSideTurnLeaseUnavailableError("Director side turn Valkey release 命令失败", cause);
      }
      return scriptBoolean(reply, "release");
    },
    startRenewal: (lease) => {
      assertOpen();
      assertConnection(lease);
      const renewalId = `${lease.leaseKey}:${lease.ownerToken}`;
      if (supervisors.has(renewalId)) {
        throw new DirectorSideLeaseRenewalAlreadyStartedError(lease.leaseKey);
      }

      let resolveOutcome: (outcome: DirectorSideLeaseRenewalOutcome) => void = () => undefined;
      const outcome = new Promise<DirectorSideLeaseRenewalOutcome>((resolve) => {
        resolveOutcome = resolve;
      });
      let active = true;
      let timer: NodeJS.Timeout | undefined;
      let inFlight: Promise<void> | undefined;
      let unsubscribe = (): void => undefined;
      const isActive = (): boolean => active;
      const finish = (result: DirectorSideLeaseRenewalOutcome): void => {
        if (!active) return;
        active = false;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        unsubscribe();
        supervisors.delete(renewalId);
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
              if (owned) schedule();
              else finish({ kind: "owner_lost" });
            } catch (cause) {
              if (isActive()) finish({ kind: "dependency_unavailable", error: toError(cause) });
            }
          })();
          inFlight = current;
          inFlightRenewals.add(current);
          void current.finally(() => {
            if (inFlight === current) inFlight = undefined;
            inFlightRenewals.delete(current);
          });
        }, DIRECTOR_SIDE_TURN_LEASE_RENEW_INTERVAL_MS);
        timer.unref();
      };

      const supervisor: DirectorSideLeaseRenewalSupervisor = {
        outcome,
        stop: async () => {
          finish({ kind: "stopped" });
          if (inFlight !== undefined) await inFlight;
        }
      };
      supervisors.set(renewalId, supervisor);
      unsubscribe = deps.client.subscribeUnavailable((error) => {
        finish({ kind: "dependency_unavailable", error });
      });
      if (isActive() && (!deps.client.isReady || deps.client.connectionEpoch !== lease.connectionEpoch)) {
        finish({
          kind: "dependency_unavailable",
          error: new DirectorSideTurnLeaseUnavailableError("建立 side 续租监督器时 Valkey 连接代次已变化")
        });
      }
      schedule();
      return supervisor;
    },
    close() {
      closePromise ??= (async () => {
        closed = true;
        await Promise.all([...supervisors.values()].map(async (supervisor) => supervisor.stop()));
        await Promise.all([...inFlightRenewals]);
      })();
      return closePromise;
    }
  };
  return service;
}
