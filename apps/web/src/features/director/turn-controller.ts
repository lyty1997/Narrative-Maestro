/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有一个 Director 发送意图，按请求证据和有界窗口编排同步发送、对账与释放。
 */

import { requestTimeout } from "../../api/request-timeout.ts";
import {
  createUuidV7,
  DirectorMessageCreateRequestSchema,
  type ChapterWorkspace,
  type DirectorMessageCreateRequest,
  type DirectorMessageResource
} from "@narrative-maestro/shared";

import {
  AuthEpochChangedError,
  AuthEpochUnavailableError,
  AuthTransitionInProgressError,
  AuthTransitionSupersededError
} from "../../api/auth-epoch.ts";
import {
  ApiClientContractError,
  ApiError,
  type OperationIdentity,
  type RequestGuard,
  type RequestContext
} from "../../api/client.ts";
import { canSendDirectorTurn, canStartExplicitDirectorTurn } from "./chat-model.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import {
  DirectorHistoryIntegrityError,
  DirectorMessageIndex,
  plainDirectorMessage,
  type DirectorHistorySnapshot
} from "./message-index.ts";
import {
  reduceDirectorTurn,
  startDirectorTurn,
  type DirectorTurnEvent,
  type DirectorTurnState
} from "./turn-reconciler.ts";

export interface DirectorTurnPorts {
  isActive?(): boolean;
  subscribeRetirement?(listener: () => void): () => void;
  subscribeHistory?(
    listener: (history: DirectorHistorySnapshot | DirectorHistoryIntegrityError) => void
  ): () => void;
  /** 同一 session/project 的视图共享 turn；纯测试 port 可以独立运行。 */
  shareOwner?(create: (restored?: DirectorTurnSnapshot) => DirectorTurnOwner): DirectorTurnController;
  send(
    body: Readonly<DirectorMessageCreateRequest>,
    identity: OperationIdentity,
    assertActive?: RequestGuard
  ): Promise<unknown>;
  readHistory(
    context: RequestContext & {
      readonly signal: AbortSignal;
      readonly includeWorkspace?: boolean;
      readonly assertActive?: () => void;
      readonly observe?: (history: DirectorHistorySnapshot) => void;
    }
  ): Promise<DirectorHistorySnapshot>;
  readProject?(
    context: RequestContext & { readonly signal: AbortSignal; readonly assertActive?: () => void }
  ): Promise<void>;
  retainHistory?(messages: readonly Readonly<DirectorMessageResource>[]): void;
}

export interface DirectorTurnControllerOptions {
  readonly ports: DirectorTurnPorts;
  readonly createMessageId?: () => string;
  readonly createKey?: () => IdempotencyKey;
  readonly createTraceId?: () => string;
}

export interface DirectorTurnSnapshot {
  readonly turn: DirectorTurnState | null;
  readonly traceId: string | null;
  readonly error: unknown;
  readonly historyError: unknown;
  readonly projectRefreshError: unknown;
  readonly reconciling: boolean;
  readonly busy: boolean;
  /** 当前可由 detach 结束的本地等待；与发送 key 是否结算相互独立。 */
  readonly activeRequest: "post" | "get" | null;
  /** 尚需展示或诊断的旧回合；新意图不能覆盖旧 key 的未知结局。 */
  readonly retainedTurns: readonly RetainedDirectorTurn[];
}

export const EMPTY_DIRECTOR_TURN_SNAPSHOT: DirectorTurnSnapshot = Object.freeze({
  turn: null,
  traceId: null,
  error: null,
  historyError: null,
  projectRefreshError: null,
  reconciling: false,
  busy: false,
  activeRequest: null,
  retainedTurns: Object.freeze([])
});

export interface RetainedDirectorTurn {
  readonly turn: DirectorTurnState;
  readonly traceId: string;
  readonly error: unknown;
}

export interface ChapterTurn {
  readonly workspace: ChapterWorkspace;
  /** 只在首次真正发送前核对编辑期，之后始终按原身份与冻结版本对账。 */
  readonly current: () => boolean;
}

export interface DirectorTurnController {
  getSnapshot(): DirectorTurnSnapshot;
  subscribe(listener: () => void): () => void;
  send(content: string, chapter?: ChapterTurn): Promise<void>;
  startNewTurn(content: string, chapter?: ChapterTurn): Promise<void>;
  retry(): Promise<void>;
  continueReconciliation(key?: IdempotencyKey): Promise<void>;
  refreshResources(): Promise<void>;
  detach(): void;
  dispose(): Promise<void>;
}

export interface DirectorTurnOwner extends DirectorTurnController {
  getReleaseSnapshot(): DirectorTurnSnapshot;
}

export class DirectorTurnControllerError extends Error {
  override readonly name = "DirectorTurnControllerError";
}

class ChapterChangedBeforeSend extends Error {}

interface WindowOwner {
  readonly start: number;
  readonly monotonicStart: number;
  deadline: ReturnType<typeof setTimeout>;
  next?: ReturnType<typeof setTimeout>;
  active: boolean;
}

interface TurnOwner {
  readonly traceId: string;
  turn: DirectorTurnState;
  request?: AbortController;
  requestKind?: "post" | "get";
  projectRequest?: AbortController;
  window?: WindowOwner;
  busy: boolean;
  detachPending?: boolean;
  postQueued?: boolean;
  preparingChapter?: boolean;
  historyHandedOff?: boolean;
  unsettled?: boolean;
  confirmKey?: boolean;
  resuming?: boolean;
}

type Failure = "unknown" | "processing" | "retryable" | "final" | "local";

const POST_RESPONSE_FAILURES = new Set([
  "unexpected_content_type",
  "malformed_json",
  "malformed_success_envelope",
  "malformed_error_envelope"
]);
// 这些错误只会在 Director 幂等记录开始后产生或从其终态重放，能结算先前同 key 的未知请求。
const KEY_FINAL_FAILURES = new Set([
  "director.message_id_conflict",
  "director.turn_superseded",
  "project.invalid_transition",
  "content_safety.blocked",
  "quota.daily_token_limit_reached",
  "quota.project_monthly_cost_limit_reached"
]);
const PROJECT_RECONCILIATION_FAILURES = new Set([
  "director.turn_superseded",
  "project.invalid_transition",
  "project.not_found"
]);
const RECONCILIATION_WINDOW_MS = 30_000;
const RECONCILIATION_OFFSETS_MS = [5_000, 11_000, 19_000, 29_000];

function classifyFailure(error: unknown): Failure {
  if (error instanceof ChapterChangedBeforeSend) return "local";
  if (error instanceof ApiError) {
    if (error.directorFinalReplay === true) return "final";
    if (error.errorCode === "request.idempotency_in_progress") return "processing";
    if (
      error.errorCode === "director.turn_in_progress" ||
      error.errorCode === "system.dependency_unavailable" ||
      error.errorCode === "llm.gateway_circuit_tripped"
    )
      return "retryable";
    // Gateway 把 retryable 与 final 压到同一错误码；只能保留原身份，交服务端决定 replay。
    if (error.errorCode === "system.unknown") return "unknown";
    return "final";
  }
  if (error instanceof ApiClientContractError && !POST_RESPONSE_FAILURES.has(error.reason)) return "local";
  // abort、网络失败和损坏的 HTTP 响应都不能证明服务端没有提交。
  return "unknown";
}

/** 即使 transport 忽略 signal，调用方也能结束等待；迟到结果只能被丢弃。 */
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = (): void => {
      signal.removeEventListener("abort", aborted);
      reject(
        signal.reason instanceof Error ? signal.reason : new Error("请求已取消", { cause: signal.reason })
      );
    };
    operation.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error instanceof Error ? error : new Error("请求以非 Error 原因失败", { cause: error }));
      }
    );
    if (signal.aborted) aborted();
    else signal.addEventListener("abort", aborted, { once: true });
  });
}

export function createDirectorTurnController(options: DirectorTurnControllerOptions): DirectorTurnController {
  return (
    options.ports.shareOwner?.((restored) => createTurnOwner(options, restored)) ?? createTurnOwner(options)
  );
}

function createTurnOwner(
  options: DirectorTurnControllerOptions,
  restored?: DirectorTurnSnapshot
): DirectorTurnOwner {
  const { ports, createMessageId = createUuidV7, createTraceId = createUuidV7 } = options;
  const createKey = options.createKey ?? (() => createIdempotencyKey("director.message.create"));
  const listeners = new Set<() => void>();
  const tasks = new Set<Promise<void>>();
  let disposed = false;
  let accepting = true;
  let unsubscribeRetirement = (): void => undefined;
  let unsubscribeHistory = (): void => undefined;
  let current: TurnOwner | undefined =
    restored?.turn && restored.traceId
      ? { turn: restored.turn, traceId: restored.traceId, busy: false, unsettled: true }
      : undefined;
  let snapshot: DirectorTurnSnapshot = restored ?? EMPTY_DIRECTOR_TURN_SNAPSHOT;

  function alive(owner: TurnOwner): boolean {
    if (disposed || current !== owner) return false;
    if (ports.isActive?.() === false) {
      endWindow(owner);
      owner.request?.abort();
      owner.projectRequest?.abort();
      return false;
    }
    return true;
  }

  function publish(owner: TurnOwner, changes: Partial<DirectorTurnSnapshot> = {}): void {
    if (!alive(owner)) return;
    snapshot = Object.freeze({
      ...snapshot,
      ...changes,
      turn: owner.turn,
      traceId: owner.traceId,
      busy: owner.busy || owner.window !== undefined,
      activeRequest: owner.requestKind ?? (owner.postQueued ? "post" : null)
    });
    for (const listener of [...listeners]) {
      if (!alive(owner)) break;
      listener();
    }
  }

  function reduce(
    owner: TurnOwner,
    event: DirectorTurnEvent,
    changes: Partial<DirectorTurnSnapshot> = {}
  ): void {
    if (!alive(owner)) return;
    owner.turn = reduceDirectorTurn(owner.turn, event).state;
    changes = retainView(owner, changes);
    publish(owner, changes);
  }

  function retainView(
    owner: TurnOwner,
    changes: Partial<DirectorTurnSnapshot> = {}
  ): Partial<DirectorTurnSnapshot> {
    const view = owner.turn.view;
    if (owner.turn.status === "conflict") return changes;
    if (view.kind !== "paired" && view.kind !== "pending_reply") return changes;
    owner.historyHandedOff = false;
    if (!ports.retainHistory) return changes;
    try {
      ports.retainHistory(view.kind === "paired" ? [view.user, view.reply] : [view.user]);
      return changes;
    } catch (error: unknown) {
      return { ...changes, historyError: error };
    }
  }

  function includesView(history: DirectorHistorySnapshot, turn: DirectorTurnState): boolean {
    const view = turn.view;
    if (view.kind !== "paired" && view.kind !== "pending_reply") return true;
    try {
      const index = new DirectorMessageIndex(history.messages);
      return index.merge(view.kind === "paired" ? [view.user, view.reply] : [view.user]) === index;
    } catch (error: unknown) {
      if (error instanceof DirectorHistoryIntegrityError) return false;
      throw error;
    }
  }

  function track(task: Promise<void>): Promise<void> {
    tasks.add(task);
    void task.then(
      () => tasks.delete(task),
      () => tasks.delete(task)
    );
    return task;
  }

  function endWindow(owner: TurnOwner): void {
    const window = owner.window;
    if (!window) return;
    window.active = false;
    clearTimeout(window.deadline);
    if (window.next !== undefined) clearTimeout(window.next);
    delete owner.window;
  }

  async function io<T>(
    owner: TurnOwner,
    kind: "post" | "get",
    run: (signal: AbortSignal) => Promise<T>,
    timeoutMs?: number,
    window?: WindowOwner
  ): Promise<T> {
    const controller = new AbortController();
    owner.request = controller;
    owner.requestKind = kind;
    if (kind === "post" && owner.detachPending) {
      delete owner.detachPending;
      controller.abort();
    }
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            controller.abort(
              requestTimeout(
                new DirectorTurnControllerError(kind === "post" ? "本章委托等待超时" : "权威历史读取超时")
              )
            );
          }, timeoutMs);
    try {
      publish(owner);
      // 先登记取消所有权，port 同步重入 detach/dispose 时也不能遗失请求。
      const operation = Promise.resolve().then(() => {
        assertActive(owner, window);
        controller.signal.throwIfAborted();
        return run(controller.signal);
      });
      return await abortable(operation, controller.signal);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (owner.request === controller) {
        delete owner.request;
        delete owner.requestKind;
        publish(owner);
      }
    }
  }

  function observeHistory(
    owner: TurnOwner,
    history: DirectorHistorySnapshot,
    changes: Partial<DirectorTurnSnapshot> = {}
  ): void {
    if (!alive(owner)) return;
    const event = { type: "authoritative_pages_merged", ...history } as const;
    const plain = history.includesWorkspace
      ? { ...event, messages: history.messages.map(plainDirectorMessage) }
      : event;
    const observe = (turn: DirectorTurnState) => {
      if (!turn.intent.body.workspace) return reduceDirectorTurn(turn, plain).state;
      return history.includesWorkspace === false ? turn : reduceDirectorTurn(turn, event).state;
    };
    const retainedTurns = snapshot.retainedTurns.map((retained) => {
      const turn = observe(retained.turn);
      return turn === retained.turn ? retained : Object.freeze({ ...retained, turn });
    });
    owner.turn = observe(owner.turn);
    // 同一份历史对每个身份的投影一起发布；GET 行不能充当任何 key 的 POST 结局。
    if (ports.retainHistory) {
      try {
        for (const retained of retainedTurns) {
          const view = retained.turn.view;
          if (retained.turn.status === "conflict") continue;
          if (view.kind === "paired") ports.retainHistory([view.user, view.reply]);
          else if (view.kind === "pending_reply") ports.retainHistory([view.user]);
        }
      } catch (error: unknown) {
        changes = { ...changes, historyError: error };
      }
    }
    publish(owner, retainView(owner, { ...changes, retainedTurns: Object.freeze(retainedTurns) }));
  }

  async function read(owner: TurnOwner, window?: WindowOwner): Promise<DirectorHistorySnapshot | null> {
    if (!active(owner, window)) return null;
    let observed: DirectorHistorySnapshot | undefined;
    const observe = (history: DirectorHistorySnapshot, changes: Partial<DirectorTurnSnapshot> = {}): void => {
      if (!active(owner, window)) return;
      observed = history;
      observeHistory(owner, history, changes);
    };
    try {
      const history = await io(
        owner,
        "get",
        (signal) =>
          ports.readHistory({
            traceId: owner.traceId,
            ...(owner.turn.intent.body.workspace ||
            snapshot.retainedTurns.some(({ turn }) => turn.intent.body.workspace)
              ? { includeWorkspace: true }
              : {}),
            signal,
            observe,
            assertActive: () => {
              assertActive(owner, window);
            }
          }),
        window ? undefined : RECONCILIATION_WINDOW_MS,
        window
      );
      if (!active(owner, window)) return null;
      if (observed !== history) observe(history);
      if (!active(owner, window)) return null;
      owner.historyHandedOff = includesView(history, owner.turn);
      // 成功回合的消息已由当前分页接手；未知及失败回合仍保留 key 和结局供诊断。
      const retainedTurns = snapshot.retainedTurns.filter(
        (retained) =>
          retained.turn.status !== "succeeded" ||
          retained.turn.settlement === null ||
          !includesView(history, retained.turn)
      );
      if (owner.historyHandedOff && retainedTurns.every((retained) => includesView(history, retained.turn)))
        publish(owner, { historyError: null, retainedTurns: Object.freeze(retainedTurns) });
      else if (retainedTurns.length !== snapshot.retainedTurns.length)
        publish(owner, { retainedTurns: Object.freeze(retainedTurns) });
      return history;
    } catch (error: unknown) {
      if (!active(owner, window)) return null;
      if (retireOnAuthChange(owner, error)) return null;
      if (error instanceof DirectorHistoryIntegrityError && error.snapshot) {
        observe(error.snapshot, { historyError: error });
      } else publish(owner, { historyError: error });
      return null;
    }
  }

  function retireOnAuthChange(owner: TurnOwner, error: unknown): boolean {
    if (
      !(error instanceof AuthEpochChangedError) &&
      !(error instanceof AuthEpochUnavailableError) &&
      !(error instanceof AuthTransitionInProgressError) &&
      !(error instanceof AuthTransitionSupersededError)
    )
      return false;
    accepting = false;
    endWindow(owner);
    reduce(owner, { type: "outcome_unknown" }, { error, reconciling: false });
    disposed = true;
    unsubscribeRetirement();
    unsubscribeHistory();
    listeners.clear();
    return true;
  }

  async function refreshProject(owner: TurnOwner, window?: WindowOwner): Promise<void> {
    if (!ports.readProject || !active(owner, window)) return;
    const controller = new AbortController();
    owner.projectRequest = controller;
    const timer = window
      ? undefined
      : setTimeout(() => {
          controller.abort(requestTimeout(new DirectorTurnControllerError("项目刷新超时")));
        }, RECONCILIATION_WINDOW_MS);
    try {
      // 在发布错误给视图前同步登记项目未确认状态，避免同步卸载时遗失刷新责任。
      const operation = (async () => {
        assertActive(owner, window);
        controller.signal.throwIfAborted();
        return ports.readProject?.({
          traceId: owner.traceId,
          signal: controller.signal,
          assertActive: () => {
            assertActive(owner, window);
          }
        });
      })();
      await abortable(operation, controller.signal);
      if (!active(owner, window)) return;
      publish(owner, { projectRefreshError: null });
    } catch (error: unknown) {
      if (!active(owner, window)) return;
      if (!controller.signal.aborted || error instanceof DirectorTurnControllerError) {
        publish(owner, { projectRefreshError: error });
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (owner.projectRequest === controller) delete owner.projectRequest;
    }
  }

  function terminal(owner: TurnOwner): boolean {
    return (
      (owner.turn.status === "succeeded" && (!owner.confirmKey || owner.turn.settlement !== null)) ||
      owner.turn.status === "failed_final" ||
      owner.turn.status === "conflict"
    );
  }

  function activeWindow(owner: TurnOwner, window: WindowOwner): boolean {
    if (!alive(owner) || owner.window !== window || !window.active) return false;
    if (windowElapsed(window) >= RECONCILIATION_WINDOW_MS) {
      expireWindow(owner, window);
      return false;
    }
    return true;
  }

  function windowElapsed(window: WindowOwner): number {
    // 单调钟抵御系统时间回拨；部分浏览器在设备休眠时暂停单调钟，因此也检查墙钟。
    return Math.max(0, Date.now() - window.start, performance.now() - window.monotonicStart);
  }

  function active(owner: TurnOwner, window?: WindowOwner): boolean {
    return window ? activeWindow(owner, window) : alive(owner);
  }

  function assertActive(owner: TurnOwner, window?: WindowOwner): void {
    if (!active(owner, window)) throw new DOMException("Director turn 已退休或对账已截止", "AbortError");
  }

  function expireWindow(owner: TurnOwner, window: WindowOwner): void {
    if (!alive(owner) || owner.window !== window || !window.active) return;
    const request = owner.request;
    const projectRequest = owner.projectRequest;
    const historyPending = owner.requestKind === "get";
    const historyNeedsHandoff = owner.turn.status === "succeeded" && !owner.historyHandedOff;
    const projectPending = projectRequest !== undefined;
    const known = terminal(owner);
    endWindow(owner);
    request?.abort(
      historyPending ? requestTimeout(new DirectorTurnControllerError("权威历史读取超时")) : undefined
    );
    projectRequest?.abort(
      projectPending ? requestTimeout(new DirectorTurnControllerError("项目刷新超时")) : undefined
    );
    reduce(
      owner,
      { type: "outcome_unknown" },
      {
        reconciling: false,
        ...(known && (historyPending || historyNeedsHandoff)
          ? { historyError: new DirectorTurnControllerError("权威历史读取超时") }
          : {}),
        ...(known && projectPending
          ? { projectRefreshError: new DirectorTurnControllerError("项目刷新超时") }
          : {})
      }
    );
  }

  async function handleFailure(owner: TurnOwner, error: unknown, window?: WindowOwner): Promise<void> {
    if (!active(owner, window)) return;
    if (retireOnAuthChange(owner, error)) return;
    // 取令牌期间断线或停止等待尚未发出委托。不能进入可绕开本章编辑权检查的重放流程。
    let failure = owner.preparingChapter ? "local" : classifyFailure(error);
    // replay 的前置拒绝只描述这次尝试；不能抹掉先前进入服务端的可能性。
    if (
      owner.unsettled &&
      (failure === "local" ||
        (failure === "final" &&
          (!(error instanceof ApiError) ||
            (!error.directorFinalReplay && !KEY_FINAL_FAILURES.has(error.errorCode)))))
    )
      failure = "unknown";
    if (failure === "processing" || failure === "unknown" || failure === "retryable") owner.unsettled = true;
    const projectRefresh =
      error instanceof ApiError && PROJECT_RECONCILIATION_FAILURES.has(error.errorCode)
        ? refreshProject(owner, window)
        : Promise.resolve();
    publish(owner, { error });
    if (!active(owner, window)) {
      await projectRefresh;
      return;
    }
    if (failure === "processing" || failure === "unknown") {
      reduce(owner, { type: "processing" });
      if (!window && alive(owner) && !terminal(owner)) startWindow(owner);
      await projectRefresh;
      return;
    }

    // 明确拒绝先冻结 key 的结局，再读历史；retryable 则等 GET 结束才向界面开放显式重试。
    if (failure === "final" && error instanceof ApiError)
      reduce(owner, { type: "failed_final", reason: error.errorCode });
    else if (failure === "local") reduce(owner, { type: "failed_final" });
    if (!active(owner, window)) {
      await projectRefresh;
      return;
    }
    // 已拒绝也先读取权威行；未落库的 retryable 在 GET 后撤下乐观行，原身份仍保留。
    const [history] = await Promise.all([read(owner, window), projectRefresh]);
    if (!active(owner, window)) return;
    endWindow(owner);
    if (failure === "retryable") {
      reduce(
        owner,
        {
          type: "retryable",
          removeOptimistic: history !== null && !history.hasNextPage
        },
        { reconciling: false, ...(owner.turn.status === "succeeded" ? { error: null } : {}) }
      );
    } else publish(owner, { reconciling: false });
  }

  async function post(owner: TurnOwner, window?: WindowOwner, chapter?: ChapterTurn): Promise<void> {
    if (!active(owner, window)) return;
    delete owner.postQueued;
    try {
      const response = await io(
        owner,
        "post",
        (signal) =>
          ports.send(
            owner.turn.intent.body,
            {
              idempotencyKey: owner.turn.intent.key,
              traceId: owner.traceId,
              signal
            },
            (stage) => {
              assertActive(owner, window);
              if (!chapter) return;
              // 唯一一次令牌刷新前，前一次 HTTP 已明确被防伪校验拒绝。
              if (stage === "preparing") owner.preparingChapter = true;
              if (!chapter.current()) throw new ChapterChangedBeforeSend("原稿或编辑权限已变化");
              if (stage === "sending") owner.preparingChapter = false;
            }
          ),
        !window && owner.turn.intent.body.workspace ? RECONCILIATION_WINDOW_MS : undefined,
        window
      );
      if (!active(owner, window)) return;
      owner.turn = reduceDirectorTurn(owner.turn, { type: "sync_response", response }).state;
      if (owner.turn.status === "conflict") {
        endWindow(owner);
        publish(owner, { reconciling: false });
        return;
      }
      if (owner.turn.status === "succeeded" && terminal(owner)) {
        publish(owner, retainView(owner, { error: null }));
        await read(owner, window);
        if (window && activeWindow(owner, window)) {
          endWindow(owner);
          publish(owner, { reconciling: false });
        }
      } else {
        owner.unsettled = true;
        publish(owner);
        // stream、半响应和不完整成功信封只提供诊断，不能作为同步成功。
        if (!window) startWindow(owner);
      }
    } catch (error: unknown) {
      await handleFailure(owner, error, window);
    }
  }

  async function round(owner: TurnOwner, window: WindowOwner): Promise<void> {
    if (!activeWindow(owner, window)) return;
    const history = await read(owner, window);
    if (!activeWindow(owner, window)) return;
    if (terminal(owner)) {
      endWindow(owner);
      publish(owner, { reconciling: false, ...(owner.turn.status === "succeeded" ? { error: null } : {}) });
      return;
    }
    // 对账 GET 失败时不能根据旧缓存猜测服务端状态，也不发 POST。
    if (history) await post(owner, window);
    if (!activeWindow(owner, window)) return;
    const elapsed = windowElapsed(window);
    const next = RECONCILIATION_OFFSETS_MS.find((offset) => offset > elapsed);
    if (next !== undefined) {
      window.next = setTimeout(() => {
        delete window.next;
        launchRound(owner, window);
      }, next - elapsed);
    }
  }

  function launchRound(owner: TurnOwner, window: WindowOwner): void {
    void track(round(owner, window)).catch((error: unknown) => {
      if (!activeWindow(owner, window)) return;
      endWindow(owner);
      reduce(owner, { type: "outcome_unknown" }, { error, reconciling: false });
    });
  }

  function startWindow(owner: TurnOwner): void {
    if (!alive(owner) || owner.window || terminal(owner)) return;
    const window: WindowOwner = {
      start: Date.now(),
      monotonicStart: performance.now(),
      active: true,
      deadline: setTimeout(() => {
        expireWindow(owner, window);
      }, RECONCILIATION_WINDOW_MS)
    };
    owner.window = window;
    publish(owner, { reconciling: true });
    if (activeWindow(owner, window)) launchRound(owner, window);
  }

  function begin(owner: TurnOwner, operation: () => Promise<void>): Promise<void> {
    if (owner.busy || owner.window || !alive(owner)) return Promise.resolve();
    owner.busy = true;
    publish(owner);
    const task = Promise.resolve()
      .then(operation)
      .finally(() => {
        owner.busy = false;
        publish(owner);
      });
    return track(task);
  }

  function startSend(content: string, explicitNewTurn: boolean, chapter?: ChapterTurn): Promise<void> {
    if (!accepting || disposed || ports.isActive?.() === false) return Promise.resolve();
    // GET 找到消息对只能结束本轮轮询，普通发送仍需确认原请求的结局。
    if (
      current?.resuming ||
      (!canSendDirectorTurn(snapshot) && !(explicitNewTurn && canStartExplicitDirectorTurn(snapshot)))
    ) {
      throw new DirectorTurnControllerError("当前 Director turn 尚未结算");
    }
    if (chapter && !chapter.current()) throw new ChapterChangedBeforeSend("原稿或编辑权限已变化");
    const canonicalContent = DirectorMessageCreateRequestSchema.shape.content.parse(content);
    const previous = current;
    const retainedTurns =
      previous &&
      (!previous.historyHandedOff ||
        previous.turn.status !== "succeeded" ||
        previous.turn.settlement === null)
        ? Object.freeze([
            ...snapshot.retainedTurns,
            Object.freeze({ turn: previous.turn, traceId: previous.traceId, error: snapshot.error })
          ])
        : snapshot.retainedTurns;
    const turn = startDirectorTurn({
      type: "optimistic_started",
      key: createKey(),
      body: {
        client_message_id: createMessageId(),
        content: canonicalContent,
        response_mode: "sync",
        ...(chapter ? { workspace: chapter.workspace } : {})
      }
    });
    previous?.request?.abort();
    previous?.projectRequest?.abort();
    const owner: TurnOwner = {
      turn,
      traceId: createTraceId(),
      busy: false,
      postQueued: true,
      preparingChapter: chapter !== undefined
    };
    current = owner;
    publish(owner, { error: null, retainedTurns, reconciling: false });
    return begin(owner, () => post(owner, undefined, chapter));
  }

  function retryTurn(owner: TurnOwner): Promise<void> {
    return begin(owner, async () => {
      reduce(owner, { type: "processing" });
      const history = await read(owner);
      if (!alive(owner) || terminal(owner)) return;
      if (history) await post(owner);
      else reduce(owner, { type: "retryable" });
    });
  }

  function selectRetained(key: IdempotencyKey): TurnOwner {
    const previous = current;
    if (previous?.busy || previous?.window || previous?.resuming || previous?.turn.status === "conflict")
      throw new DirectorTurnControllerError("当前 Director turn 尚不能切换");
    const selected = snapshot.retainedTurns.find((retained) => retained.turn.intent.key === key);
    if (!selected) throw new DirectorTurnControllerError("指定的 Director turn 不能继续对账");
    if (
      selected.turn.settlement !== null ||
      selected.turn.status === "failed_final" ||
      selected.turn.status === "conflict" ||
      !["outcome_unknown", "retryable", "succeeded"].includes(selected.turn.status)
    )
      throw new DirectorTurnControllerError("指定的 Director turn 不能继续对账");
    const retainedTurns = snapshot.retainedTurns.filter((retained) => retained !== selected);
    if (
      previous &&
      (!previous.historyHandedOff ||
        previous.turn.status !== "succeeded" ||
        previous.turn.settlement === null)
    )
      retainedTurns.push(
        Object.freeze({ turn: previous.turn, traceId: previous.traceId, error: snapshot.error })
      );
    const owner: TurnOwner = {
      turn: selected.turn,
      traceId: selected.traceId,
      busy: false,
      unsettled: true,
      confirmKey: true,
      resuming: true
    };
    current = owner;
    try {
      publish(owner, {
        error: selected.error,
        retainedTurns: Object.freeze(retainedTurns),
        reconciling: false
      });
    } catch (error: unknown) {
      delete owner.resuming;
      throw error;
    }
    return owner;
  }

  const controller: DirectorTurnOwner = {
    getSnapshot: () => snapshot,
    getReleaseSnapshot() {
      // 最后一个视图关闭会中止准备工作。保留输入，不把从未出站的委托交给新视图补发。
      if (!current?.preparingChapter || snapshot.turn?.status !== "optimistic") return snapshot;
      return { ...snapshot, turn: reduceDirectorTurn(snapshot.turn, { type: "failed_final" }).state };
    },
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send(content, chapter) {
      return startSend(content, false, chapter);
    },
    startNewTurn(content, chapter) {
      return startSend(content, true, chapter);
    },
    retry() {
      const owner = current;
      if (!accepting || !owner || !alive(owner) || owner.resuming || owner.turn.status !== "retryable")
        return Promise.resolve();
      return retryTurn(owner);
    },
    continueReconciliation(key) {
      if (!accepting || disposed || ports.isActive?.() === false) return Promise.resolve();
      let owner = current;
      let selected = false;
      if (key !== undefined && key !== owner?.turn.intent.key) {
        owner = selectRetained(key);
        selected = true;
      }
      if (!owner || !alive(owner) || (owner.resuming && !selected)) {
        if (selected && owner) delete owner.resuming;
        return Promise.resolve();
      }
      if (owner.busy || owner.window) {
        if (selected) delete owner.resuming;
        return Promise.resolve();
      }
      const explicitKey = key !== undefined;
      if (owner.turn.settlement !== null || owner.turn.status === "conflict") {
        if (selected) delete owner.resuming;
        return Promise.resolve();
      }
      if (
        owner.turn.status !== "outcome_unknown" &&
        !(explicitKey && ["retryable", "succeeded"].includes(owner.turn.status))
      ) {
        if (selected) delete owner.resuming;
        return Promise.resolve();
      }
      if (explicitKey) owner.confirmKey = true;
      owner.resuming = true;
      try {
        if (owner.turn.status === "retryable") return retryTurn(owner);
        reduce(owner, { type: "reconciliation_resumed" });
        startWindow(owner);
        return Promise.resolve();
      } finally {
        delete owner.resuming;
      }
    },
    refreshResources() {
      const owner = current;
      if (!accepting || !owner || !alive(owner) || owner.resuming) return Promise.resolve();
      return begin(owner, async () => {
        await Promise.all([
          snapshot.historyError ? read(owner) : Promise.resolve(),
          snapshot.projectRefreshError ? refreshProject(owner) : Promise.resolve()
        ]);
      });
    },
    detach() {
      if (!accepting || !current || !alive(current)) return;
      if (current.request) current.request.abort();
      else if (current.postQueued) current.detachPending = true;
    },
    async dispose() {
      if (!disposed) {
        disposed = true;
        unsubscribeRetirement();
        unsubscribeHistory();
        const owner = current;
        if (owner) {
          endWindow(owner);
          owner.request?.abort();
          owner.projectRequest?.abort();
        }
        if (ports.isActive?.() === false) {
          current = undefined;
          snapshot = EMPTY_DIRECTOR_TURN_SNAPSHOT;
        }
        listeners.clear();
      }
      await Promise.allSettled([...tasks]);
    }
  };
  const release = ports.subscribeRetirement?.(() => {
    void controller.dispose();
  });
  unsubscribeRetirement = release ?? (() => undefined);
  function alreadyDisposed(): boolean {
    return disposed;
  }
  if (alreadyDisposed()) unsubscribeRetirement();
  else {
    const stopHistory = ports.subscribeHistory?.((history) => {
      const owner = current;
      if (!owner || !alive(owner)) return;
      if (history instanceof DirectorHistoryIntegrityError) {
        if (history.snapshot) observeHistory(owner, history.snapshot, { historyError: history });
        else publish(owner, { historyError: history });
      } else observeHistory(owner, history);
    });
    unsubscribeHistory = stopHistory ?? (() => undefined);
    if (alreadyDisposed()) unsubscribeHistory();
  }
  return controller;
}
