/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将 Writer typed SSE chunk 归约为 attempt-local 预览、usage journal 与显式 durable/reconcile effects。
 */

import {
  findWriterTerminalUsageViolation,
  type WriterDonePayload,
  type WriterProgressStage,
  type WriterSseChunk
} from "@narrative-maestro/shared";

import {
  appendWriterPreviewSegment,
  createWriterPreviewSegments,
  type WriterPreviewSegments
} from "./preview-segments.ts";

type WriterContentChunk = Extract<WriterSseChunk, { readonly type: "content" }>;
type WriterThinkingChunk = Extract<WriterSseChunk, { readonly type: "thinking" }>;
type WriterProgressChunk = Extract<WriterSseChunk, { readonly type: "progress" }>;
type WriterUsageChunk = Extract<WriterSseChunk, { readonly type: "usage" }>;
type WriterErrorChunk = Extract<WriterSseChunk, { readonly type: "error" }>;
type WriterDoneChunk = Extract<WriterSseChunk, { readonly type: "done" }>;

export type WriterStreamStatus =
  | "idle"
  | "connecting"
  | "streaming"
  | "committing_git"
  | "updating_chapter"
  | "completed"
  | "failed"
  | "cancelled";

export type WriterStreamReception =
  "not_started" | "receiving" | "ended_without_terminal" | "locally_aborted" | "terminal_received";

export type WriterPreviewDisposition = "attempt_only" | "discarded" | "durable_refetch_required";

export interface WriterStreamPreview {
  /** 持久分段使每个 content delta 保持 O(1) append；consumer 只能按有界批次 materialize，禁止逐 delta 展开。 */
  readonly contentChunks: WriterPreviewSegments<WriterContentChunk>;
  /** 原始 thinking 只供诊断/阶段判断，普通用户界面不得直接渲染。 */
  readonly diagnosticThinkingChunks: WriterPreviewSegments<WriterThinkingChunk>;
  /** preview 永远不是 durable 正文；成功也只能等待权威 refetch。 */
  readonly disposition: WriterPreviewDisposition;
}

export interface WriterStreamState {
  readonly status: WriterStreamStatus;
  readonly reception: WriterStreamReception;
  readonly lastSequence: number;
  readonly desynced: boolean;
  readonly progress: WriterProgressChunk | null;
  /** 每个 usage_event_id 至多一项；调用方不得把最后一项当作逻辑请求总成本。 */
  readonly usageJournal: readonly WriterUsageChunk[];
  readonly streamError: WriterErrorChunk | null;
  readonly terminal: WriterDoneChunk | null;
  readonly preview: WriterStreamPreview;
}

export type WriterStreamInput =
  | { readonly type: "connect" }
  | { readonly type: "chunk"; readonly chunk: Readonly<WriterSseChunk> }
  | { readonly type: "stream_ended" }
  | { readonly type: "local_abort" };

export type WriterPartialPreviewDiscardReason =
  "failed" | "cancelled" | "stream_ended_without_done" | "local_abort";

export type WriterReconcileReason = "stream_ended_without_done" | "local_abort";

export type WriterStreamEffect =
  | {
      readonly type: "prompt_stream_refresh";
      readonly expectedSequence: number;
      readonly receivedSequence: number;
    }
  | {
      readonly type: "discard_partial_preview";
      readonly reason: WriterPartialPreviewDiscardReason;
      readonly hadContent: boolean;
      readonly hadThinking: boolean;
    }
  | {
      readonly type: "reconcile_writer_operation";
      readonly reason: WriterReconcileReason;
      /** 对账先读 metadata；该 effect 不携带、更不能提交 preview 正文。 */
      readonly metadataOnly: true;
    }
  | {
      readonly type: "refetch_durable_chapter";
      readonly includeContent: true;
      /** 下游 settlement 以服务端 done 身份校验；preview 不进入 effect payload。 */
      readonly terminal: WriterDoneChunk;
    };

export interface WriterStreamReduction {
  readonly state: WriterStreamState;
  readonly effects: readonly WriterStreamEffect[];
}

export type WriterStreamReducerFailure =
  | "invalid_transition"
  | "stream_closed"
  | "late_semantic_chunk"
  | "terminal_protocol_violation"
  | "terminal_usage_mismatch";

export class WriterStreamReducerError extends Error {
  override readonly name = "WriterStreamReducerError";
  readonly reason: WriterStreamReducerFailure;

  constructor(reason: WriterStreamReducerFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

const NO_EFFECTS: readonly WriterStreamEffect[] = Object.freeze([]);

export function createWriterStreamState(): WriterStreamState {
  return {
    status: "idle",
    reception: "not_started",
    lastSequence: 0,
    desynced: false,
    progress: null,
    usageJournal: [],
    streamError: null,
    terminal: null,
    preview: {
      contentChunks: createWriterPreviewSegments(),
      diagnosticThinkingChunks: createWriterPreviewSegments(),
      disposition: "attempt_only"
    }
  };
}

function unchanged(state: WriterStreamState): WriterStreamReduction {
  return { state, effects: NO_EFFECTS };
}

function assertNever(value: never): never {
  throw new Error(`未处理的 Writer stream discriminant: ${String(value)}`);
}

function hasPartialPreview(preview: Readonly<WriterStreamPreview>): boolean {
  return preview.contentChunks.count > 0 || preview.diagnosticThinkingChunks.count > 0;
}

function discardPartialPreviewEffect(
  preview: Readonly<WriterStreamPreview>,
  reason: WriterPartialPreviewDiscardReason
): WriterStreamEffect | undefined {
  if (!hasPartialPreview(preview)) return undefined;
  return {
    type: "discard_partial_preview",
    reason,
    hadContent: preview.contentChunks.count > 0,
    hadThinking: preview.diagnosticThinkingChunks.count > 0
  };
}

function activeStatusForProgress(
  current: WriterStreamStatus,
  stage: WriterProgressStage
): WriterStreamStatus {
  switch (stage) {
    case "queued":
    case "assembling_context":
    case "calling_provider":
    case "streaming":
      return current === "connecting" ? "streaming" : current;
    case "committing_git":
      return current === "updating_chapter" ? current : "committing_git";
    case "updating_chapter":
    case "completed":
      // progress.completed 只表示服务端已走完阶段；业务 completed 仍必须等待 done.succeeded。
      return "updating_chapter";
  }
}

function activeStreamingStatus(current: WriterStreamStatus): WriterStreamStatus {
  return current === "connecting" ? "streaming" : current;
}

function assertChunkAdmission(state: Readonly<WriterStreamState>): void {
  switch (state.reception) {
    case "receiving":
      return;
    case "terminal_received":
      throw new WriterStreamReducerError(
        "late_semantic_chunk",
        "Writer stream 已收到 done，拒绝更高 sequence 的迟到语义 chunk"
      );
    case "ended_without_terminal":
    case "locally_aborted":
      throw new WriterStreamReducerError("stream_closed", "Writer stream 已关闭，拒绝迟到 chunk");
    case "not_started":
      throw new WriterStreamReducerError(
        "invalid_transition",
        "Writer stream 尚未进入 connecting，不能接收 chunk"
      );
  }
}

function assertErrorFollowup(state: Readonly<WriterStreamState>, chunk: Readonly<WriterSseChunk>): void {
  if (state.streamError === null || chunk.type === "done") return;
  throw new WriterStreamReducerError(
    "terminal_protocol_violation",
    "Writer SSE error 后只允许接收 done.failed"
  );
}

function usageId(entry: Readonly<WriterUsageChunk>): string {
  return entry.payload.usage_event_id.toLowerCase();
}

function assertTerminalUsageMatchesJournal(
  usageJournal: readonly WriterUsageChunk[],
  payload: Readonly<WriterDonePayload>,
  deliveryMode: "live" | "terminal_replay"
): void {
  const violation = findWriterTerminalUsageViolation({
    terminal: payload,
    observedUsage: usageJournal.map((entry) => entry.payload),
    deliveryMode
  });
  switch (violation) {
    case null:
      return;
    case "successful_attempt_missing":
      throw new WriterStreamReducerError(
        "terminal_protocol_violation",
        "Writer done.succeeded 前必须收到 attempt_status=succeeded 的 usage"
      );
    case "terminal_replay_contains_observed_usage":
      throw new WriterStreamReducerError(
        "terminal_protocol_violation",
        "Writer terminal replay 不能包含当前 stream usage journal"
      );
    case "duplicate_terminal_usage_identity":
      throw new WriterStreamReducerError(
        "terminal_usage_mismatch",
        "Writer done.usage_event_ids 不能包含重复 identity"
      );
    case "observed_usage_not_covered":
      throw new WriterStreamReducerError(
        "terminal_usage_mismatch",
        "Writer done.usage_event_ids 未覆盖当前 stream 已接收的 usage journal"
      );
    case "observed_usage_not_ordered_suffix":
      throw new WriterStreamReducerError(
        "terminal_usage_mismatch",
        "Writer done.usage_event_ids 必须以当前 stream usage journal 作为有序后缀"
      );
    default:
      return assertNever(violation);
  }
}

function isCanonicalSuccessReplay(
  state: Readonly<WriterStreamState>,
  chunk: Readonly<WriterDoneChunk>
): boolean {
  return (
    chunk.payload.completion_status === "succeeded" &&
    !state.desynced &&
    state.lastSequence === 2 &&
    chunk.sequence === 2 &&
    state.progress?.sequence === 1 &&
    state.progress.payload.stage === "completed" &&
    state.usageJournal.length === 0 &&
    state.preview.contentChunks.count === 0 &&
    state.preview.diagnosticThinkingChunks.count === 0
  );
}

function assertTerminalProtocol(state: Readonly<WriterStreamState>, chunk: Readonly<WriterDoneChunk>): void {
  const completionStatus = chunk.payload.completion_status;
  if (completionStatus === "failed" && state.streamError === null) {
    throw new WriterStreamReducerError(
      "terminal_protocol_violation",
      "Writer done.failed 前必须收到类型化 error"
    );
  }
  if (completionStatus !== "failed" && state.streamError !== null) {
    throw new WriterStreamReducerError(
      "terminal_protocol_violation",
      "Writer SSE error 后的 done 必须是 failed"
    );
  }
  assertTerminalUsageMatchesJournal(
    state.usageJournal,
    chunk.payload,
    isCanonicalSuccessReplay(state, chunk) ? "terminal_replay" : "live"
  );
}

function withGap(
  state: Readonly<WriterStreamState>,
  sequence: number
): { readonly state: WriterStreamState; readonly effects: readonly WriterStreamEffect[] } {
  const expectedSequence = state.lastSequence + 1;
  if (sequence === expectedSequence) {
    return { state: { ...state, lastSequence: sequence }, effects: NO_EFFECTS };
  }
  return {
    state: { ...state, lastSequence: sequence, desynced: true },
    effects: [
      {
        type: "prompt_stream_refresh",
        expectedSequence,
        receivedSequence: sequence
      }
    ]
  };
}

function reduceDone(
  state: WriterStreamState,
  chunk: Readonly<WriterDoneChunk>,
  leadingEffects: readonly WriterStreamEffect[]
): WriterStreamReduction {
  assertTerminalProtocol(state, chunk);
  switch (chunk.payload.completion_status) {
    case "succeeded":
      return {
        state: {
          ...state,
          status: "completed",
          reception: "terminal_received",
          terminal: chunk,
          preview: { ...state.preview, disposition: "durable_refetch_required" }
        },
        effects: [
          ...leadingEffects,
          { type: "refetch_durable_chapter", includeContent: true, terminal: chunk }
        ]
      };
    case "failed": {
      const discard = discardPartialPreviewEffect(state.preview, "failed");
      return {
        state: {
          ...state,
          status: "failed",
          reception: "terminal_received",
          terminal: chunk,
          preview: { ...state.preview, disposition: "discarded" }
        },
        effects: discard === undefined ? leadingEffects : [...leadingEffects, discard]
      };
    }
    case "cancelled": {
      const discard = discardPartialPreviewEffect(state.preview, "cancelled");
      return {
        state: {
          ...state,
          status: "cancelled",
          reception: "terminal_received",
          terminal: chunk,
          preview: { ...state.preview, disposition: "discarded" }
        },
        effects: discard === undefined ? leadingEffects : [...leadingEffects, discard]
      };
    }
  }
}

function reduceChunk(state: WriterStreamState, chunk: Readonly<WriterSseChunk>): WriterStreamReduction {
  // duplicate / out-of-order chunk 永远先按 sequence 去重；terminal 的精确重放也因此保持幂等。
  if (chunk.sequence <= state.lastSequence) return unchanged(state);
  assertChunkAdmission(state);
  assertErrorFollowup(state, chunk);

  const sequenced = withGap(state, chunk.sequence);
  const next = sequenced.state;
  switch (chunk.type) {
    case "content":
      return {
        state: {
          ...next,
          status: activeStreamingStatus(next.status),
          preview: {
            ...next.preview,
            contentChunks: appendWriterPreviewSegment(next.preview.contentChunks, chunk)
          }
        },
        effects: sequenced.effects
      };
    case "thinking":
      return {
        state: {
          ...next,
          status: activeStreamingStatus(next.status),
          preview: {
            ...next.preview,
            diagnosticThinkingChunks: appendWriterPreviewSegment(next.preview.diagnosticThinkingChunks, chunk)
          }
        },
        effects: sequenced.effects
      };
    case "progress":
      return {
        state: {
          ...next,
          status: activeStatusForProgress(next.status, chunk.payload.stage),
          progress: chunk
        },
        effects: sequenced.effects
      };
    case "usage": {
      const id = usageId(chunk);
      const duplicate = next.usageJournal.some((entry) => usageId(entry) === id);
      return {
        state: {
          ...next,
          status: activeStreamingStatus(next.status),
          usageJournal: duplicate ? next.usageJournal : [...next.usageJournal, chunk]
        },
        effects: sequenced.effects
      };
    }
    case "error":
      return {
        state: {
          ...next,
          status: activeStreamingStatus(next.status),
          streamError: chunk
        },
        effects: sequenced.effects
      };
    case "done":
      return reduceDone(next, chunk, sequenced.effects);
  }
}

function closeWithoutTerminal(
  state: WriterStreamState,
  reason: WriterReconcileReason
): WriterStreamReduction {
  if (state.reception === "terminal_received") return unchanged(state);
  if (state.reception === "ended_without_terminal" || state.reception === "locally_aborted") {
    return unchanged(state);
  }
  if (state.reception !== "receiving") {
    throw new WriterStreamReducerError(
      "invalid_transition",
      "Writer stream 尚未连接，不能结束或执行本地 abort"
    );
  }

  const discardReason: WriterPartialPreviewDiscardReason = reason;
  const discard = discardPartialPreviewEffect(state.preview, discardReason);
  const reconcile: WriterStreamEffect = {
    type: "reconcile_writer_operation",
    reason,
    metadataOnly: true
  };
  return {
    state: {
      ...state,
      reception: reason === "local_abort" ? "locally_aborted" : "ended_without_terminal",
      preview: { ...state.preview, disposition: "discarded" }
    },
    effects: discard === undefined ? [reconcile] : [discard, reconcile]
  };
}

/**
 * reducer 只解释已经通过 endpoint schema 的 typed chunk；它不执行 fetch/cache/store/router 副作用。
 */
export function reduceWriterStream(
  state: WriterStreamState,
  input: Readonly<WriterStreamInput>
): WriterStreamReduction {
  switch (input.type) {
    case "connect":
      if (state.status !== "idle" || state.reception !== "not_started") {
        throw new WriterStreamReducerError(
          "invalid_transition",
          "同一 Writer reducer state 只能从 idle 进入 connecting 一次"
        );
      }
      return {
        state: { ...state, status: "connecting", reception: "receiving" },
        effects: NO_EFFECTS
      };
    case "chunk":
      return reduceChunk(state, input.chunk);
    case "stream_ended":
      return closeWithoutTerminal(state, "stream_ended_without_done");
    case "local_abort":
      return closeWithoutTerminal(state, "local_abort");
    default:
      return assertNever(input);
  }
}
