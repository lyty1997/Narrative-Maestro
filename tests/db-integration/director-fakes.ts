/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用主会话租约、可计数网关与 PostgreSQL 使用流水，允许指定并发屏障。
 */

import {
  DirectorGatewayError,
  type DirectorGatewayStreamEvent,
  type DirectorLeaseRenewalOutcome,
  type DirectorLeaseRenewalSupervisor,
  type DirectorLlmGatewayPort,
  type DirectorMainTurnLeaseService,
  type WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7, type UUIDv7 } from "@narrative-maestro/shared";
export const MODEL = "mock-director";
export interface TestBarrier {
  readonly entered: Promise<void>;
  wait(): Promise<void>;
  release(): void;
}

export function createBarrier(): TestBarrier {
  let signalEntered: () => void = () => undefined;
  let signalReleased: () => void = () => undefined;
  let released = false;
  const entered = new Promise<void>((resolve) => {
    signalEntered = resolve;
  });
  const release = new Promise<void>((resolve) => {
    signalReleased = resolve;
  });
  return {
    entered,
    wait: () => {
      signalEntered();
      return release;
    },
    release: () => {
      if (released) return;
      released = true;
      signalReleased();
    }
  };
}

export interface FakeLease extends DirectorMainTurnLeaseService {
  readonly acquireCalls: number;
  readonly releaseCalls: number;
  reportOwnerLost(): void;
}

export interface FakeLeaseOptions {
  readonly acquireFailure?: Error;
  readonly beforeRelease?: () => Promise<void>;
  readonly ownerProbeBarrier?: TestBarrier;
}

export function createFakeLease(options: Readonly<FakeLeaseOptions> = {}): FakeLease {
  let acquireCalls = 0;
  let releaseCalls = 0;
  let locked = false;
  let currentOwner: string | null = null;
  let reportRenewalOutcome: ((outcome: DirectorLeaseRenewalOutcome) => void) | undefined;

  return {
    get acquireCalls() {
      return acquireCalls;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    acquire: (tenantId, conversationId) => {
      acquireCalls += 1;
      if (options.acquireFailure !== undefined) return Promise.reject(options.acquireFailure);
      if (locked) return Promise.resolve({ acquired: false });
      locked = true;
      const ownerToken = createUuidV7();
      currentOwner = ownerToken;
      return Promise.resolve({
        acquired: true,
        lease: {
          tenantId,
          conversationId,
          key: `test:director:${tenantId}:${conversationId}`,
          ownerToken,
          connectionEpoch: 1
        }
      });
    },
    renew: (lease) => Promise.resolve(locked && currentOwner === lease.ownerToken),
    isOwner: async (lease) => {
      // 先冻结 probe 观察值，精确模拟 EVAL 已读到 owner、响应尚未回到调用方时 renewal 判定失权。
      const owned = locked && currentOwner === lease.ownerToken;
      await options.ownerProbeBarrier?.wait();
      return owned;
    },
    release: async (lease) => {
      releaseCalls += 1;
      if (currentOwner !== lease.ownerToken) return false;
      await options.beforeRelease?.();
      locked = false;
      currentOwner = null;
      return true;
    },
    startRenewal: () => {
      let settled = false;
      let settle: (outcome: DirectorLeaseRenewalOutcome) => void = () => undefined;
      const outcome = new Promise<DirectorLeaseRenewalOutcome>((resolve) => {
        settle = resolve;
      });
      reportRenewalOutcome = (renewalOutcome) => {
        if (settled) return;
        settled = true;
        settle(renewalOutcome);
      };
      const supervisor: DirectorLeaseRenewalSupervisor = {
        outcome,
        stop: () => {
          reportRenewalOutcome?.({ kind: "stopped" });
          return Promise.resolve();
        }
      };
      return supervisor;
    },
    reportOwnerLost: () => {
      if (reportRenewalOutcome === undefined) {
        throw new Error("续租监督器尚未启动");
      }
      reportRenewalOutcome({ kind: "owner_lost" });
    },
    close: () => Promise.resolve()
  };
}

type GatewayOutcome = "success" | "retryable_failure" | "final_failure";

export interface FakeGateway extends DirectorLlmGatewayPort {
  readonly calls: number;
}

export interface FakeGatewayOptions {
  readonly outcomes?: readonly GatewayOutcome[];
  readonly barrier?: TestBarrier;
  readonly afterUsage?: (taskId: UUIDv7) => Promise<void>;
  readonly content?: string;
  readonly answer?: (request: Parameters<DirectorLlmGatewayPort["callStream"]>[1]) => string;
  readonly successfulAttemptNo?: number;
  readonly successfulRetryCount?: number;
}

export function createFakeGateway(
  withTenantTransaction: WithTenantTransaction,
  options: Readonly<FakeGatewayOptions> = {}
): FakeGateway {
  let calls = 0;
  const fallback = options.content ?? "先确定他真正想夺回的是什么，再让第一重冲突逼他为此付出代价。";
  return {
    get calls() {
      return calls;
    },
    planCall: () => ({
      model: MODEL,
      inputBudgetTokens: 16_000,
      maxOutputTokens: 4_000,
      contextWindowTokens: 32_000
    }),
    async callStream(meterContext, request, observer, callOptions) {
      calls += 1;
      const content = options.answer?.(request) ?? fallback;
      callOptions.executionSignal.throwIfAborted();
      await options.barrier?.wait();
      const outcome = options.outcomes?.[calls - 1] ?? options.outcomes?.at(-1) ?? "success";
      if (outcome === "retryable_failure" || outcome === "final_failure") {
        const callId = createUuidV7();
        throw new DirectorGatewayError("llm.provider_timeout", outcome === "retryable_failure", {}, [], {
          callId,
          attemptNo: 1,
          retryCount: 0
        });
      }

      const successfulAttemptNo = options.successfulAttemptNo ?? 1;
      const successfulRetryCount = options.successfulRetryCount ?? 0;
      await observer.onEvent({
        type: "progress",
        stage: "streaming",
        attemptNo: successfulAttemptNo
      });
      await observer.onEvent({ type: "content", text: content, contentOffset: content.length });
      const callId = createUuidV7();
      const usage = await withTenantTransaction(meterContext, (db) =>
        db.usage.appendUsageEvent({
          tenantId: meterContext.tenantId,
          userId: meterContext.userId,
          projectId: meterContext.projectId,
          chapterId: null,
          callId,
          taskId: request.taskId,
          taskKind: request.taskKind,
          provider: "mock_director",
          modelRequested: request.model ?? MODEL,
          modelUsed: request.model ?? MODEL,
          status: "succeeded",
          isByok: false,
          inputTokens: 20,
          outputTokens: 12,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: 0,
          currency: "CNY",
          traceId: request.traceId,
          errorCode: null,
          periodMonth: "2026-08-01"
        })
      );
      const usageEvent: DirectorGatewayStreamEvent = {
        type: "usage",
        attempt: {
          callId,
          usageEventId: usage.id,
          attemptNo: successfulAttemptNo,
          attemptStatus: "succeeded",
          providerFamily: "mock",
          modelUsed: request.model ?? MODEL,
          inputTokens: 20,
          outputTokens: 12,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: 0,
          currency: "CNY"
        }
      };
      await observer.onEvent(usageEvent);
      await options.afterUsage?.(request.taskId);
      return {
        content,
        finalAttempt: { callId, attemptNo: successfulAttemptNo, retryCount: successfulRetryCount },
        usageEventIds: [usage.id]
      };
    }
  };
}
