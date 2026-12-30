/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有一次显式阶段决策及其重试身份，按权威项目读取收敛未知结果。
 */

import { requestTimeout } from "../../api/request-timeout.ts";
import {
  createUuidV7,
  type ProjectResource,
  type ProjectStatus,
  type StageAdvanceRequest
} from "@narrative-maestro/shared";

import { ApiClientContractError, ApiError, type OperationIdentity } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";

export interface StageAdvanceOperation {
  readonly body: Readonly<StageAdvanceRequest>;
  readonly key: IdempotencyKey;
  readonly traceId: string;
}

export type StageAdvancePhase =
  "idle" | "submitting" | "reading" | "unknown" | "retryable" | "rejected" | "refresh_failed" | "reached";

export interface StageAdvanceSnapshot {
  readonly phase: StageAdvancePhase;
  readonly operation: StageAdvanceOperation | null;
  /** POST 成功与后来观察到项目已推进是不同证据。 */
  readonly confirmed: boolean;
  readonly error: unknown;
  readonly readError: unknown;
}

export const EMPTY_STAGE_ADVANCE_SNAPSHOT: StageAdvanceSnapshot = Object.freeze({
  phase: "idle",
  operation: null,
  confirmed: false,
  error: null,
  readError: null
});

export const STAGE_PROJECT_READ_TIMEOUT_MS = 30_000;

export interface StageAdvancePorts {
  readonly isActive: () => boolean;
  readonly submit: (
    operation: StageAdvanceOperation,
    identity: OperationIdentity,
    assertActive: () => void
  ) => Promise<void>;
  readonly read: (
    context: Readonly<{ signal: AbortSignal; traceId: string; assertActive: () => void }>
  ) => Promise<Readonly<ProjectResource>>;
  /** 写入已确认时先约束项目读取；目标仅由读取确认时也需失效列表。 */
  readonly confirmed: () => void;
  readonly invalidateList: () => void;
  /** 最后一个视图离开时让项目缓存进入未确认状态，由仍在的工作台接手。 */
  readonly handoff: (recover: boolean) => void;
}

export interface StageAdvanceController {
  readonly getSnapshot: () => StageAdvanceSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly start: (allowed: boolean) => Promise<void>;
  readonly continue: (allowed: boolean) => Promise<void>;
  readonly observeProject: (project: Readonly<ProjectResource>) => void;
  readonly suspend: (recover?: boolean) => void;
  readonly retire: () => void;
}

interface Attempt {
  readonly operation: StageAdvanceOperation;
  readonly abort: AbortController;
  readonly promise: Promise<void>;
  confirmed: boolean;
  wasUnknown: boolean;
}

class StageAdvanceReadError extends Error {
  override readonly name = "StageAdvanceReadError";
}

const RESPONSE_FAILURES = new Set([
  "unexpected_content_type",
  "malformed_json",
  "malformed_success_envelope",
  "malformed_error_envelope"
]);

/** 只接受 OUTLINE 或其后继；导入前的状态不能证明这次阶段目标已达成。 */
export function isAtOrBeyondOutline(status: ProjectStatus): boolean {
  return ["OUTLINE", "RULES", "KNOWLEDGE_GRAPH", "WRITING", "COMPLETED"].includes(status);
}

/** 即使 transport 不配合 abort，调用方也能结束等待；迟到的 promise 仍有拒绝处理。 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancelled = (): void => {
      signal.removeEventListener("abort", cancelled);
      reject(
        signal.reason instanceof Error ? signal.reason : new Error("阶段决策已取消", { cause: signal.reason })
      );
    };
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", cancelled);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", cancelled);
        reject(error instanceof Error ? error : new Error("阶段决策请求失败", { cause: error }));
      }
    );
    if (signal.aborted) cancelled();
    else signal.addEventListener("abort", cancelled, { once: true });
  });
}

function failedBeforeRequest(error: unknown): boolean {
  return error instanceof ApiClientContractError && !RESPONSE_FAILURES.has(error.reason);
}

export function createStageAdvanceController(
  ports: StageAdvancePorts,
  factories: Readonly<{
    decisionId?: () => string;
    key?: () => IdempotencyKey;
    traceId?: () => string;
  }> = {}
): StageAdvanceController {
  let snapshot = EMPTY_STAGE_ADVANCE_SNAPSHOT;
  let attempt: Attempt | null = null;
  let uncertain: StageAdvanceOperation | null = null;
  let retired = false;
  const listeners = new Set<() => void>();

  function publish(next: StageAdvanceSnapshot): void {
    snapshot = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  }

  function state(
    phase: StageAdvancePhase,
    operation: StageAdvanceOperation,
    confirmed: boolean,
    error: unknown = null,
    readError: unknown = null
  ): void {
    publish({ phase, operation, confirmed, error, readError });
  }

  function valid(current: Attempt): boolean {
    return attempt === current && !retired && ports.isActive() && !current.abort.signal.aborted;
  }

  function isCurrentObservation(observed: StageAdvanceSnapshot): boolean {
    return snapshot === observed && attempt === null && !retired && ports.isActive();
  }

  function assertActive(current: Attempt): void {
    if (!valid(current)) throw new DOMException("阶段决策已停止等待", "AbortError");
  }

  async function read(current: Attempt): Promise<Readonly<ProjectResource>> {
    assertActive(current);
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort(requestTimeout(new StageAdvanceReadError("读取项目超时，请重新确认当前阶段")));
    }, STAGE_PROJECT_READ_TIMEOUT_MS);
    const signal = AbortSignal.any([current.abort.signal, deadline.signal]);
    const assertReadActive = (): void => {
      assertActive(current);
      signal.throwIfAborted();
    };
    try {
      return await abortable(
        ports.read({ signal, traceId: current.operation.traceId, assertActive: assertReadActive }),
        signal
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function reconcile(current: Attempt, error: unknown): Promise<void> {
    state("reading", current.operation, current.confirmed, error);
    try {
      const project = await read(current);
      assertActive(current);
      if (isAtOrBeyondOutline(project.status)) {
        if (!current.confirmed) ports.invalidateList();
        assertActive(current);
        state("reached", current.operation, current.confirmed, error);
      } else if (project.status !== "INSPIRATION") {
        state(
          current.confirmed ? "refresh_failed" : "unknown",
          current.operation,
          current.confirmed,
          error,
          new StageAdvanceReadError("项目读取返回了无法证明阶段推进的状态")
        );
      } else if (current.confirmed) {
        state(
          "refresh_failed",
          current.operation,
          true,
          error,
          new StageAdvanceReadError("已确认的推进结果与最新项目阶段不一致")
        );
      } else {
        state("unknown", current.operation, false, error);
      }
    } catch (readError: unknown) {
      if (!valid(current)) return;
      state(
        current.confirmed ? "refresh_failed" : "unknown",
        current.operation,
        current.confirmed,
        error,
        readError
      );
    }
  }

  async function send(current: Attempt): Promise<void> {
    assertActive(current);
    state("submitting", current.operation, current.confirmed);
    try {
      assertActive(current);
      await abortable(
        ports.submit(
          current.operation,
          {
            idempotencyKey: current.operation.key,
            traceId: current.operation.traceId,
            signal: current.abort.signal
          },
          () => {
            assertActive(current);
          }
        ),
        current.abort.signal
      );
      assertActive(current);
      current.confirmed = true;
      ports.confirmed();
      assertActive(current);
      await reconcile(current, null);
    } catch (error: unknown) {
      if (!valid(current)) return;
      if (error instanceof ApiError && error.errorCode === "director.turn_in_progress") {
        state("retryable", current.operation, false, error);
        return;
      }
      if (
        error instanceof ApiError &&
        (error.errorCode === "project.minimum_structure_missing" ||
          error.errorCode === "project.invalid_transition" ||
          (!current.wasUnknown &&
            (error.errorCode === "project.not_found" ||
              error.errorCode === "auth.csrf_invalid" ||
              error.errorCode === "auth.session_expired")))
      ) {
        state("rejected", current.operation, false, error);
        if (error.errorCode === "project.invalid_transition" || error.errorCode === "project.not_found") {
          ports.invalidateList();
          if (!valid(current)) return;
          try {
            await read(current);
          } catch (readError: unknown) {
            if (valid(current)) state("rejected", current.operation, false, error, readError);
          }
        }
        return;
      }
      if (!current.wasUnknown && failedBeforeRequest(error)) {
        state("rejected", current.operation, false, error);
        return;
      }
      current.wasUnknown = true;
      uncertain = current.operation;
      await reconcile(current, error);
    }
  }

  function run(
    operation: StageAdvanceOperation,
    mode: "start" | "continue",
    allowed: boolean
  ): Promise<void> {
    if (attempt) return attempt.promise;
    if (retired || !ports.isActive()) return Promise.resolve();
    let finish!: () => void;
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const current: Attempt = {
      operation,
      abort: new AbortController(),
      promise,
      confirmed: snapshot.confirmed,
      wasUnknown: uncertain === operation
    };
    attempt = current;
    const execute = async (): Promise<void> => {
      if (mode === "continue") {
        state("reading", operation, current.confirmed, snapshot.error);
        try {
          const project = await read(current);
          assertActive(current);
          if (isAtOrBeyondOutline(project.status)) {
            if (!current.confirmed) ports.invalidateList();
            assertActive(current);
            state("reached", operation, current.confirmed);
            return;
          }
          if (project.status !== "INSPIRATION") {
            state(
              current.confirmed ? "refresh_failed" : "unknown",
              operation,
              current.confirmed,
              null,
              new StageAdvanceReadError("项目读取返回了无法证明阶段推进的状态")
            );
            return;
          }
          if (current.confirmed) {
            state(
              "refresh_failed",
              operation,
              true,
              null,
              new StageAdvanceReadError("项目尚未反映已确认的推进")
            );
            return;
          }
          if (!allowed) {
            state("unknown", operation, false);
            return;
          }
        } catch (error: unknown) {
          if (valid(current))
            state(
              current.confirmed ? "refresh_failed" : "unknown",
              operation,
              current.confirmed,
              null,
              error
            );
          return;
        }
      }
      await send(current);
    };
    void execute().then(
      () => {
        if (attempt === current) attempt = null;
        finish();
      },
      (error: unknown) => {
        if (valid(current))
          state(current.confirmed ? "refresh_failed" : "unknown", operation, current.confirmed, error);
        if (attempt === current) attempt = null;
        finish();
      }
    );
    return promise;
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start(allowed) {
      if (attempt) return attempt.promise;
      if (!allowed || retired || !ports.isActive() || !["idle", "rejected"].includes(snapshot.phase))
        return Promise.resolve();
      const operation: StageAdvanceOperation = Object.freeze({
        body: Object.freeze({
          from_status: "INSPIRATION",
          to_status: "OUTLINE",
          user_decision_id: (factories.decisionId ?? createUuidV7)()
        }),
        key: (factories.key ?? (() => createIdempotencyKey("project.stage.advance")))(),
        traceId: (factories.traceId ?? createUuidV7)()
      });
      return run(operation, "start", true);
    },
    continue(allowed) {
      if (attempt) return attempt.promise;
      if (!snapshot.operation || !["unknown", "retryable", "refresh_failed"].includes(snapshot.phase))
        return Promise.resolve();
      return run(snapshot.operation, "continue", allowed);
    },
    observeProject(project) {
      if (
        !attempt &&
        snapshot.operation &&
        ["unknown", "refresh_failed"].includes(snapshot.phase) &&
        isAtOrBeyondOutline(project.status) &&
        !retired &&
        ports.isActive()
      ) {
        const observed = snapshot;
        if (!snapshot.confirmed) ports.invalidateList();
        if (isCurrentObservation(observed) && observed.operation)
          state("reached", observed.operation, observed.confirmed, observed.error);
      }
    },
    suspend(recover = true) {
      const current = attempt;
      if (!current) return;
      if (!current.confirmed && (current.wasUnknown || snapshot.phase === "submitting"))
        uncertain = current.operation;
      // 先交接身份，再 abort；同步订阅回调可以在此期间挂载接手者。
      attempt = null;
      if (snapshot.phase !== "reached" && snapshot.phase !== "rejected") {
        snapshot = Object.freeze({
          phase: current.confirmed ? "refresh_failed" : "unknown",
          operation: current.operation,
          confirmed: current.confirmed,
          error: null,
          readError: null
        });
      }
      if (snapshot.phase !== "reached") ports.handoff(recover);
      current.abort.abort(new DOMException("已离开阶段决策页面", "AbortError"));
      for (const listener of [...listeners]) listener();
    },
    retire() {
      retired = true;
      uncertain = null;
      const current = attempt;
      attempt = null;
      current?.abort.abort(new DOMException("Session 已轮换", "AbortError"));
      snapshot = EMPTY_STAGE_ADVANCE_SNAPSHOT;
      for (const listener of [...listeners]) listener();
      listeners.clear();
    }
  };
}
