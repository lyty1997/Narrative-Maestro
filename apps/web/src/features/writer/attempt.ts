/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将冻结的生成操作交给单个 SSE 读者，隔离同键任务身份与迟到回调。
 */

import {
  ChapterGenerateRequestSchema,
  UuidSchema,
  WRITER_SSE_FRAMING_LIMITS,
  WriterSseChunkSchema,
  type WriterSseChunk
} from "@narrative-maestro/shared";
import { z } from "zod";
import {
  ApiClientContractError,
  ApiError,
  CsrfSessionEpochChangedError,
  defineEndpoint,
  openSse,
  type OpenSseResult,
  type RequestGuard
} from "../../api/client.ts";
import { waitForWriteOperation, WriteDispatch, WriteTimeoutError } from "../../api/operation-utils.ts";
import { ApiPreResponseNetworkError, ApiResponseReadError } from "../../api/transport-errors.ts";
import { SseParserError, parseSse } from "../../api/sse.ts";
import { requireWriterOperation, type WriterOperation } from "./action.ts";
import { createWriterStreamState, reduceWriterStream, type WriterStreamReduction } from "./stream-reducer.ts";

const GENERATE = defineEndpoint({
  method: "POST",
  requestSchema: z.object({ chapterId: UuidSchema, body: ChapterGenerateRequestSchema }).strict(),
  path: ({ chapterId }) => `/api/v1/chapters/${chapterId}/generate`,
  body: ({ body }) => body,
  eventSchema: WriterSseChunkSchema,
  sseFramingLimits: WRITER_SSE_FRAMING_LIMITS,
  policy: { csrf: "required", idempotency: "required", response: "sse" }
});

export interface WriterAttemptUpdate extends WriterStreamReduction {
  readonly operation: WriterOperation;
  readonly receiving: boolean;
}

export interface WriterTerminal extends WriterStreamReduction {
  readonly kind: "terminal";
  readonly operation: WriterOperation;
  readonly taskId: string;
}

export type WriterAttemptResult =
  | WriterTerminal
  | (WriterStreamReduction & {
      readonly kind: "reconcile";
      readonly operation: WriterOperation;
      readonly cause: unknown;
    })
  | { readonly kind: "detached" };

export class WriterAttemptError extends Error {
  override readonly name = "WriterAttemptError";
  constructor(readonly reason: "busy" | "settled" | "disposed" | "request" | "task" | "trace" | "chapter") {
    super(`Writer 流接收约束不满足（${reason}）`);
  }
}

export class WriterNotSentError extends Error {
  override readonly name = "WriterNotSentError";
}

type Opening = OpenSseResult<typeof WriterSseChunkSchema>;
type AttemptScope =
  | { readonly dispatch: WriteDispatch; readonly isCurrent?: () => boolean }
  | { readonly assertWindowOpen: () => void };

interface Admission {
  busy: boolean;
  settled: boolean;
  taskId?: string;
  retiring?: Promise<void>;
}

// 弱关联到 #240 签发的不可变操作。HTTP request 可以换代，同键 task 不可换代。
const admissions = new WeakMap<WriterOperation, Admission>();

function validateIdentity(
  operation: WriterOperation,
  admission: Admission,
  requestId: string | undefined,
  chunk: WriterSseChunk
): void {
  if (requestId !== undefined && chunk.request_id.toLowerCase() !== requestId)
    throw new WriterAttemptError("request");
  if (chunk.trace_id.toLowerCase() !== operation.identity.traceId) throw new WriterAttemptError("trace");
  if (admission.taskId !== undefined && chunk.task_id.toLowerCase() !== admission.taskId)
    throw new WriterAttemptError("task");
  // 非终态信封没有章节字段，只有 done 可以验证路由与流是否属于同章。
  if (chunk.type === "done" && chunk.payload.chapter_id?.toLowerCase() !== operation.chapterId)
    throw new WriterAttemptError("chapter");
}

function needsReconcile(error: unknown): boolean {
  if (error instanceof ApiError) {
    return (
      error.errorCode === "request.idempotency_in_progress" ||
      error.errorCode === "system.unknown" ||
      error.errorCode === "system.dependency_unavailable"
    );
  }
  if (error instanceof ApiClientContractError) {
    return [
      "malformed_json",
      "malformed_error_envelope",
      "missing_sse_body",
      "unexpected_content_type"
    ].includes(error.reason);
  }
  return (
    error instanceof ApiPreResponseNetworkError ||
    error instanceof ApiResponseReadError ||
    error instanceof WriteTimeoutError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

/** 首次只约束握手。重放已有五分钟总截止，连补取令牌后的实际出站也须在该窗口内。 */
async function openWriter(
  operation: WriterOperation,
  admission: Admission,
  signal: AbortSignal,
  scope: AttemptScope
): Promise<Opening> {
  const dispatch = "dispatch" in scope ? scope.dispatch : new WriteDispatch();
  const check = (): void => {
    signal.throwIfAborted();
    if ("assertWindowOpen" in scope) scope.assertWindowOpen();
  };
  let opening: Promise<Opening> | undefined;
  const send = (requestSignal: AbortSignal, assertActive: RequestGuard): Promise<Opening> => {
    opening = openSse(GENERATE, {
      input: { chapterId: operation.chapterId, body: operation.body },
      context: { ...operation.identity, signal: requestSignal },
      assertActive: (stage) => {
        if (stage === "sending" && "dispatch" in scope && scope.isCurrent && !scope.isCurrent())
          throw new WriterNotSentError("章节或本章安排已有变化，请先查看最新版本。");
        assertActive(stage);
      }
    });
    return opening;
  };
  if (admission.retiring) await admission.retiring;
  check();
  try {
    return "assertWindowOpen" in scope
      ? await send(signal, dispatch.guard(check))
      : await waitForWriteOperation(send, signal, check, dispatch);
  } catch (error) {
    // fetch 可能忽略 abort。元数据可以先读，但下一次同键 POST 必须等迟到的流关闭。
    if (opening && (error instanceof WriteTimeoutError || signal.aborted)) {
      admission.retiring = opening.then(
        (late) => late.stream.cancel(error),
        () => undefined
      );
      if (signal.aborted) await admission.retiring;
    }
    if (error instanceof CsrfSessionEpochChangedError || error instanceof WriterNotSentError) throw error;
    if (!dispatch.mayHaveWritten || (error instanceof ApiError && error.errorCode === "auth.csrf_invalid"))
      throw new WriterNotSentError("还没开始生成，请检查网络后再试。", { cause: error });
    throw error;
  }
}

interface Attempt {
  readonly controller: AbortController;
  receiving: boolean;
}

const DETACHED = { kind: "detached" } as const;
// done 已确定业务结果。保留有限的收尾时间给独立到达的 HTTP 结束信号，正常 EOF 不等待计时器。
const TERMINAL_DRAIN_MS = 1000;

/** 只管理一次握手与流接收。发起后续同键请求属于对账控制器。 */
export class WriterAttemptController {
  #current: Attempt | undefined;
  #disposed = false;

  stopReceiving(): boolean {
    const current = this.#current;
    if (!current?.receiving) return false;
    current.receiving = false;
    current.controller.abort();
    return true;
  }

  /** 窗口到期后停止接收新帧，但已验证的终态仍归同一个等待者。 */
  endWindow(): void {
    this.#current?.controller.abort();
  }

  dispose(): void {
    this.#disposed = true;
    const previous = this.#current;
    this.#current = undefined;
    previous?.controller.abort();
  }

  async run(
    operation: WriterOperation,
    observe: (update: WriterAttemptUpdate) => void,
    scope: AttemptScope = { dispatch: new WriteDispatch() }
  ): Promise<WriterAttemptResult> {
    requireWriterOperation(operation);
    if (this.#disposed) throw new WriterAttemptError("disposed");
    const admission: Admission = admissions.get(operation) ?? { busy: false, settled: false };
    if (admission.busy) throw new WriterAttemptError("busy");
    if (admission.settled) throw new WriterAttemptError("settled");
    admission.busy = true;
    admissions.set(operation, admission);
    const previous = this.#current;
    const attempt: Attempt = { controller: new AbortController(), receiving: false };
    this.#current = attempt;
    try {
      previous?.controller.abort();
      if (this.#current !== attempt) return DETACHED;
      const result = await this.#receive(operation, admission, attempt, observe, scope);
      return this.#current === attempt ? result : DETACHED;
    } finally {
      admission.busy = false;
      if (this.#current === attempt) this.#current = undefined;
    }
  }
  async #receive(
    operation: WriterOperation,
    admission: Admission,
    attempt: Attempt,
    observe: (update: WriterAttemptUpdate) => void,
    scope: AttemptScope
  ): Promise<WriterAttemptResult> {
    const { signal } = attempt.controller;
    const current = (): boolean => this.#current === attempt;
    let reduction = reduceWriterStream(createWriterStreamState(), { type: "connect" });
    const publish = (): void => {
      observe({ ...reduction, operation, receiving: attempt.receiving });
    };
    const reconcile = (cause?: unknown): WriterAttemptResult => ({
      kind: "reconcile",
      operation,
      cause,
      ...reduceWriterStream(reduction.state, { type: signal.aborted ? "local_abort" : "stream_ended" })
    });
    publish();
    if (!current()) return DETACHED;
    let response: Opening;
    try {
      response = await openWriter(operation, admission, signal, scope);
    } catch (error) {
      if (!current()) return DETACHED;
      if (needsReconcile(error)) return reconcile(error);
      throw error;
    }
    if (!current() || signal.aborted) {
      await response.stream.cancel(signal.reason);
      return DETACHED;
    }
    attempt.receiving = true;
    try {
      publish();
    } catch (error) {
      await response.stream.cancel(error);
      throw error;
    }

    let draining: ReturnType<typeof setTimeout> | undefined;
    let reading = true;
    let requestId: string | undefined;
    let terminal: WriterTerminal | undefined;
    try {
      for await (const chunk of parseSse(response.stream, response.eventSchema, {
        limits: response.sseFramingLimits,
        signal
      })) {
        if (!current()) return DETACHED;
        signal.throwIfAborted();
        reading = false;
        validateIdentity(operation, admission, requestId, chunk);
        const previous = reduction.state;
        reduction = reduceWriterStream(previous, { type: "chunk", chunk });
        requestId ??= chunk.request_id.toLowerCase();
        admission.taskId ??= chunk.task_id.toLowerCase();
        if (reduction.state.terminal === null) {
          publish();
        } else if (!terminal) {
          attempt.receiving = false;
          admission.settled = true;
          terminal = { kind: "terminal", operation, taskId: admission.taskId, ...reduction };
          // 立即撤掉旧预览和停止按钮。结算效果只随最终返回值交付一次。
          observe({ operation, receiving: false, state: previous, effects: [] });
          if (!current()) return DETACHED;
          // 继续校验迟到帧。仅在对端迟迟不关闭时取消，卸载和对账窗口到期仍能立即中断。
          draining = setTimeout(() => {
            attempt.controller.abort();
          }, TERMINAL_DRAIN_MS);
        }
        reading = true;
      }
    } catch (error) {
      if (!current()) return DETACHED;
      if (
        !reading ||
        error instanceof CsrfSessionEpochChangedError ||
        (error instanceof SseParserError && error.reason !== "truncated_event")
      )
        throw error;
      return terminal ?? reconcile(error);
    } finally {
      if (draining !== undefined) clearTimeout(draining);
      attempt.receiving = false;
    }
    return current() ? (terminal ?? reconcile()) : DETACHED;
  }
}
