/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Writer stream reducer 的 sequence/usage 幂等、服务端终态与 partial/durable effect 边界。
 */

import { readFileSync } from "node:fs";

import { WriterSseChunkSchema, type WriterSseChunk } from "@narrative-maestro/shared";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  WriterStreamReducerError,
  createWriterStreamState,
  reduceWriterStream,
  type WriterStreamEffect,
  type WriterStreamInput,
  type WriterStreamReduction,
  type WriterStreamState
} from "../../apps/web/src/features/writer/stream-reducer.ts";
import {
  appendWriterPreviewSegment,
  createWriterPreviewSegments,
  materializeWriterPreviewSegments
} from "../../apps/web/src/features/writer/preview-segments.ts";

const TRACE_ID = "00000000-0000-7000-8000-000000000101";
const REQUEST_ID = "00000000-0000-7000-8000-000000000102";
const TASK_ID = "00000000-0000-7000-8000-000000000103";
const CHAPTER_ID = "00000000-0000-7000-8000-000000000104";
const EVENT_ID = "00000000-0000-7000-8000-000000000105";
const CALL_ID_1 = "00000000-0000-7000-8000-000000000106";
const CALL_ID_2 = "00000000-0000-7000-8000-000000000107";
const USAGE_ID_1 = "00000000-0000-7000-8000-000000000108";
const USAGE_ID_2 = "00000000-0000-7000-8000-000000000109";
const PRIOR_USAGE_ID = "00000000-0000-7000-8000-000000000110";
const OCCURRED_AT = "2026-08-31T00:00:00.000Z";

const envelope = (sequence: number) => ({
  sequence,
  trace_id: TRACE_ID,
  request_id: REQUEST_ID,
  task_id: TASK_ID,
  occurred_at: OCCURRED_AT
});

function chunk(candidate: unknown): WriterSseChunk {
  return WriterSseChunkSchema.parse(candidate);
}

function content(sequence: number, text = `正文-${String(sequence)}`): WriterSseChunk {
  return chunk({
    type: "content",
    ...envelope(sequence),
    payload: { text, content_offset: text.length }
  });
}

function thinking(sequence: number, text = `思考-${String(sequence)}`): WriterSseChunk {
  return chunk({
    type: "thinking",
    ...envelope(sequence),
    payload: { text, redacted: false }
  });
}

function progress(
  sequence: number,
  stage:
    | "queued"
    | "assembling_context"
    | "calling_provider"
    | "streaming"
    | "committing_git"
    | "updating_chapter"
    | "completed"
): WriterSseChunk {
  return chunk({
    type: "progress",
    ...envelope(sequence),
    payload: { stage, message_key: `writer.${stage}` }
  });
}

function usage(
  sequence: number,
  options: Readonly<{
    usageEventId: string;
    callId: string;
    attemptNo: number;
    attemptStatus: "succeeded" | "failed" | "partial_failed";
    costMicrounits: number;
  }>
): WriterSseChunk {
  return chunk({
    type: "usage",
    ...envelope(sequence),
    payload: {
      call_id: options.callId,
      usage_event_id: options.usageEventId,
      attempt_no: options.attemptNo,
      attempt_status: options.attemptStatus,
      provider: "deepseek",
      model_used: "deepseek-v4-flash",
      input_tokens: 100 * options.attemptNo,
      output_tokens: 50 * options.attemptNo,
      cost_microunits: options.costMicrounits,
      currency: "CNY"
    }
  });
}

function streamError(sequence: number): WriterSseChunk {
  return chunk({
    type: "error",
    ...envelope(sequence),
    payload: {
      error_code: "llm.provider_timeout",
      params: { provider_id: "deepseek" },
      retryable: true
    }
  });
}

function doneSucceeded(sequence: number, usageEventIds: readonly string[]): WriterSseChunk {
  return chunk({
    type: "done",
    ...envelope(sequence),
    payload: {
      completion_status: "succeeded",
      chapter_id: CHAPTER_ID,
      git_ref: "refs/heads/main@abc123",
      chapter_revision: 7,
      event_id: EVENT_ID,
      usage_event_ids: usageEventIds
    }
  });
}

function doneFailed(sequence: number, usageEventIds?: readonly string[]): WriterSseChunk {
  return chunk({
    type: "done",
    ...envelope(sequence),
    payload: {
      completion_status: "failed",
      chapter_id: CHAPTER_ID,
      ...(usageEventIds === undefined ? {} : { usage_event_ids: usageEventIds })
    }
  });
}

function doneCancelled(sequence: number, usageEventIds?: readonly string[]): WriterSseChunk {
  return chunk({
    type: "done",
    ...envelope(sequence),
    payload: {
      completion_status: "cancelled",
      chapter_id: CHAPTER_ID,
      ...(usageEventIds === undefined ? {} : { usage_event_ids: usageEventIds })
    }
  });
}

function connectedState(): WriterStreamState {
  return reduceWriterStream(createWriterStreamState(), { type: "connect" }).state;
}

function applyChunk(state: WriterStreamState, value: WriterSseChunk): WriterStreamReduction {
  return reduceWriterStream(state, { type: "chunk", chunk: value });
}

function reduceChunks(chunks: readonly WriterSseChunk[]): Readonly<{
  state: WriterStreamState;
  effects: readonly WriterStreamEffect[];
  statuses: readonly WriterStreamState["status"][];
}> {
  let state = connectedState();
  const effects: WriterStreamEffect[] = [];
  const statuses: WriterStreamState["status"][] = [state.status];
  for (const value of chunks) {
    const reduction = applyChunk(state, value);
    state = reduction.state;
    effects.push(...reduction.effects);
    statuses.push(state.status);
  }
  return { state, effects, statuses };
}

function expectReducerFailure(operation: () => unknown, reason: WriterStreamReducerError["reason"]): void {
  try {
    operation();
  } catch (error: unknown) {
    if (!(error instanceof WriterStreamReducerError)) throw error;
    expect(error.reason).toBe(reason);
    return;
  }
  throw new Error(`期望 WriterStreamReducerError(${reason})，实际未抛错`);
}

describe("reduceWriterStream normal 与 terminal golden", () => {
  it("连续 progress/content/thinking 与多 attempt usage 收敛 completed，成功只要求 durable refetch", () => {
    const result = reduceChunks([
      progress(1, "queued"),
      usage(2, {
        usageEventId: USAGE_ID_1,
        callId: CALL_ID_1,
        attemptNo: 1,
        attemptStatus: "failed",
        costMicrounits: 100
      }),
      thinking(3, "仅诊断的推理片段"),
      content(4, "权威 refetch 前的临时正文"),
      usage(5, {
        usageEventId: USAGE_ID_2,
        callId: CALL_ID_2,
        attemptNo: 2,
        attemptStatus: "succeeded",
        costMicrounits: 240
      }),
      progress(6, "committing_git"),
      progress(7, "updating_chapter"),
      progress(8, "completed"),
      doneSucceeded(9, [PRIOR_USAGE_ID, USAGE_ID_1, USAGE_ID_2])
    ]);

    expect(result.statuses).toEqual([
      "connecting",
      "streaming",
      "streaming",
      "streaming",
      "streaming",
      "streaming",
      "committing_git",
      "updating_chapter",
      "updating_chapter",
      "completed"
    ]);
    expect(result.state).toMatchObject({
      status: "completed",
      reception: "terminal_received",
      lastSequence: 9,
      desynced: false,
      preview: { disposition: "durable_refetch_required" },
      terminal: { type: "done", payload: { completion_status: "succeeded" } }
    });
    expect(result.state.usageJournal.map((entry) => entry.payload)).toMatchObject([
      { usage_event_id: USAGE_ID_1, attempt_no: 1, attempt_status: "failed", cost_microunits: 100 },
      {
        usage_event_id: USAGE_ID_2,
        attempt_no: 2,
        attempt_status: "succeeded",
        cost_microunits: 240
      }
    ]);
    expect(
      materializeWriterPreviewSegments(result.state.preview.contentChunks).map((entry) => entry.payload.text)
    ).toEqual(["权威 refetch 前的临时正文"]);
    expect(
      materializeWriterPreviewSegments(result.state.preview.diagnosticThinkingChunks).map(
        (entry) => entry.payload.text
      )
    ).toEqual(["仅诊断的推理片段"]);
    expect(result.effects).toHaveLength(1);
    expect(result.effects[0]).toMatchObject({
      type: "refetch_durable_chapter",
      includeContent: true,
      terminal: { payload: { completion_status: "succeeded", chapter_id: CHAPTER_ID } }
    });
    expect(result.effects[0]).not.toHaveProperty("preview");
    expect(JSON.stringify(result.effects[0])).not.toContain("权威 refetch 前的临时正文");
  });

  it("error 只记录流错误，直到 done.failed 才进入 failed 并丢弃 partial preview", () => {
    let state = connectedState();
    state = applyChunk(state, content(1, "失败前 partial")).state;
    state = applyChunk(
      state,
      usage(2, {
        usageEventId: USAGE_ID_1,
        callId: CALL_ID_1,
        attemptNo: 1,
        attemptStatus: "partial_failed",
        costMicrounits: 80
      })
    ).state;

    const errorReduction = applyChunk(state, streamError(3));
    expect(errorReduction.state).toMatchObject({
      status: "streaming",
      reception: "receiving",
      terminal: null,
      streamError: { type: "error", payload: { error_code: "llm.provider_timeout" } }
    });
    expect(errorReduction.effects).toEqual([]);

    const terminalReduction = applyChunk(errorReduction.state, doneFailed(4, [USAGE_ID_1]));
    expect(terminalReduction.state).toMatchObject({
      status: "failed",
      reception: "terminal_received",
      preview: { disposition: "discarded" }
    });
    expect(terminalReduction.effects).toEqual([
      {
        type: "discard_partial_preview",
        reason: "failed",
        hadContent: true,
        hadThinking: false
      }
    ]);
    expect(terminalReduction.effects.every((effect) => effect.type !== "refetch_durable_chapter")).toBe(true);
    expect(JSON.stringify(terminalReduction.effects)).not.toContain("失败前 partial");
  });

  it("服务端 done.cancelled 是业务 cancelled，但 partial preview 仍不可持久化", () => {
    const result = reduceChunks([
      thinking(1, "取消前 thinking"),
      content(2, "取消前 content"),
      doneCancelled(3)
    ]);

    expect(result.state).toMatchObject({
      status: "cancelled",
      reception: "terminal_received",
      streamError: null,
      preview: { disposition: "discarded" }
    });
    expect(result.effects).toEqual([
      {
        type: "discard_partial_preview",
        reason: "cancelled",
        hadContent: true,
        hadThinking: true
      }
    ]);
  });

  it("terminal-only success replay 无 content/usage 也由 done.succeeded 收敛并 refetch 正文", () => {
    const result = reduceChunks([progress(1, "completed"), doneSucceeded(2, [PRIOR_USAGE_ID])]);

    expect(result.statuses).toEqual(["connecting", "updating_chapter", "completed"]);
    expect(result.state.usageJournal).toEqual([]);
    expect(result.state.preview).toEqual({
      contentChunks: createWriterPreviewSegments(),
      diagnosticThinkingChunks: createWriterPreviewSegments(),
      disposition: "durable_refetch_required"
    });
    expect(result.effects).toHaveLength(1);
    expect(result.effects[0]?.type).toBe("refetch_durable_chapter");
  });

  it("零 usage 只允许规范 terminal replay，live 或裸 done.succeeded 都 fail loud", () => {
    expectReducerFailure(
      () => applyChunk(connectedState(), doneSucceeded(1, [PRIOR_USAGE_ID])),
      "terminal_protocol_violation"
    );

    const liveState = applyChunk(connectedState(), content(1, "缺少 usage 的 live content")).state;
    expectReducerFailure(
      () => applyChunk(liveState, doneSucceeded(2, [PRIOR_USAGE_ID])),
      "terminal_protocol_violation"
    );

    let stagedLiveState = applyChunk(connectedState(), progress(1, "queued")).state;
    stagedLiveState = applyChunk(stagedLiveState, progress(2, "completed")).state;
    expectReducerFailure(
      () => applyChunk(stagedLiveState, doneSucceeded(3, [PRIOR_USAGE_ID])),
      "terminal_protocol_violation"
    );
  });
});

describe("reduceWriterStream identity、gap 与 fail-loud", () => {
  it("sequence duplicate/out-of-order 至多应用一次，gap 标 desynced 并产生刷新提示", () => {
    let state = connectedState();
    state = applyChunk(state, content(1, "A")).state;

    const duplicate = applyChunk(state, content(1, "重复不得覆盖"));
    expect(duplicate.state).toBe(state);
    expect(duplicate.effects).toEqual([]);

    const gap = applyChunk(state, content(3, "C"));
    expect(gap.state).toMatchObject({ lastSequence: 3, desynced: true });
    expect(
      materializeWriterPreviewSegments(gap.state.preview.contentChunks).map((entry) => entry.payload.text)
    ).toEqual(["A", "C"]);
    expect(gap.effects).toEqual([
      { type: "prompt_stream_refresh", expectedSequence: 2, receivedSequence: 3 }
    ]);

    const outOfOrder = applyChunk(gap.state, content(2, "B 不得补写"));
    expect(outOfOrder.state).toBe(gap.state);
    expect(outOfOrder.effects).toEqual([]);
  });

  it("用量编号按 UUID 去重，终态后缀接受大小写变化，原事件保留", () => {
    const id = "01945678-1234-7abc-8123-000000000001";
    const first = usage(1, {
      usageEventId: id,
      callId: CALL_ID_1,
      attemptNo: 1,
      attemptStatus: "succeeded",
      costMicrounits: 100
    });
    const second = usage(2, {
      usageEventId: id.toUpperCase(),
      callId: CALL_ID_1,
      attemptNo: 1,
      attemptStatus: "succeeded",
      costMicrounits: 100
    });
    const state = applyChunk(applyChunk(connectedState(), first).state, second).state;
    expect(state.usageJournal).toEqual([first]);
    expect(applyChunk(state, doneSucceeded(3, [id.toUpperCase()])).state.status).toBe("completed");
    expect(() => applyChunk(state, doneSucceeded(3, [id, id.toUpperCase()]))).toThrow();
  });

  it("usage_event_id 去重但 sequence 继续推进，并保留多 attempt journal 而非最后一项总成本", () => {
    let state = connectedState();
    state = applyChunk(
      state,
      usage(1, {
        usageEventId: USAGE_ID_1,
        callId: CALL_ID_1,
        attemptNo: 1,
        attemptStatus: "failed",
        costMicrounits: 100
      })
    ).state;
    state = applyChunk(
      state,
      usage(2, {
        usageEventId: USAGE_ID_1,
        callId: CALL_ID_2,
        attemptNo: 2,
        attemptStatus: "succeeded",
        costMicrounits: 999
      })
    ).state;
    state = applyChunk(
      state,
      usage(3, {
        usageEventId: USAGE_ID_2,
        callId: CALL_ID_2,
        attemptNo: 2,
        attemptStatus: "succeeded",
        costMicrounits: 240
      })
    ).state;

    expect(state.lastSequence).toBe(3);
    expect(state.usageJournal.map((entry) => entry.payload.usage_event_id)).toEqual([USAGE_ID_1, USAGE_ID_2]);
    expect(state.usageJournal.map((entry) => entry.payload.cost_microunits)).toEqual([100, 240]);
    expect(state).not.toHaveProperty("totalCostMicrounits");

    const terminal = applyChunk(state, doneSucceeded(4, [USAGE_ID_1, USAGE_ID_2]));
    expect(terminal.state.status).toBe("completed");
  });

  it("全 failed/partial_failed journal 即使 terminal IDs 完全匹配也拒绝 succeeded", () => {
    const cases = [["failed"], ["partial_failed"], ["failed", "partial_failed"]] as const;

    for (const attemptStatuses of cases) {
      let state = connectedState();
      const usageEventIds: string[] = [];
      for (const [index, attemptStatus] of attemptStatuses.entries()) {
        const usageEventId = index === 0 ? USAGE_ID_1 : USAGE_ID_2;
        usageEventIds.push(usageEventId);
        state = applyChunk(
          state,
          usage(index + 1, {
            usageEventId,
            callId: index === 0 ? CALL_ID_1 : CALL_ID_2,
            attemptNo: index + 1,
            attemptStatus,
            costMicrounits: 100 + index
          })
        ).state;
      }

      expectReducerFailure(
        () =>
          applyChunk(state, doneSucceeded(attemptStatuses.length + 1, [PRIOR_USAGE_ID, ...usageEventIds])),
        "terminal_protocol_violation"
      );
    }
  });

  it("terminal 后忽略旧 sequence 精确重放，但拒绝更高 sequence 的迟到语义 chunk", () => {
    const terminal = applyChunk(connectedState(), doneCancelled(1));
    const duplicate = applyChunk(terminal.state, doneCancelled(1));
    expect(duplicate.state).toBe(terminal.state);
    expect(duplicate.effects).toEqual([]);

    expectReducerFailure(() => applyChunk(terminal.state, content(2, "done 后迟到")), "late_semantic_chunk");
  });

  it("error 后普通 chunk、缺 error 的 failed 与 usage identity 矛盾都 fail loud", () => {
    const errorState = applyChunk(connectedState(), streamError(1)).state;
    expectReducerFailure(
      () => applyChunk(errorState, content(2, "error 后不得继续")),
      "terminal_protocol_violation"
    );
    expectReducerFailure(() => applyChunk(errorState, doneCancelled(2)), "terminal_protocol_violation");
    expectReducerFailure(() => applyChunk(connectedState(), doneFailed(1)), "terminal_protocol_violation");

    const usageState = applyChunk(
      connectedState(),
      usage(1, {
        usageEventId: USAGE_ID_1,
        callId: CALL_ID_1,
        attemptNo: 1,
        attemptStatus: "succeeded",
        costMicrounits: 100
      })
    ).state;
    expectReducerFailure(
      () => applyChunk(usageState, doneSucceeded(2, [USAGE_ID_2])),
      "terminal_usage_mismatch"
    );
    expectReducerFailure(
      () => applyChunk(usageState, doneSucceeded(2, [USAGE_ID_1, USAGE_ID_1])),
      "terminal_usage_mismatch"
    );
  });
});

describe("Writer preview 持久分段", () => {
  it("append 只读取旧 tail count，并保持旧快照与 previous identity", () => {
    const first = appendWriterPreviewSegment(createWriterPreviewSegments<WriterSseChunk>(), content(1, "A"));
    const accessed: PropertyKey[] = [];
    const guarded = new Proxy(first, {
      get(target, property, receiver) {
        accessed.push(property);
        if (property !== "count") throw new Error(`append 意外读取旧前缀属性 ${String(property)}`);
        return Reflect.get(target, property, receiver);
      }
    });

    const second = appendWriterPreviewSegment(guarded, content(2, "B"));
    expect(accessed).toEqual(["count"]);
    if (second.kind !== "segment") throw new Error("append 后必须得到非空 segment");
    expect(second.previous).toBe(guarded);
    expect(materializeWriterPreviewSegments(first)).toMatchObject([{ payload: { text: "A" } }]);
  });

  it("content/thinking 各 16k delta 均 O(1) 结构共享，单次迭代 materialize 保序", () => {
    const initial = connectedState();
    const emptyContent = initial.preview.contentChunks;
    const emptyThinking = initial.preview.diagnosticThinkingChunks;
    let state = initial;

    for (let sequence = 1; sequence <= 32_000; sequence += 1) {
      if (sequence % 2 === 1) {
        const previous = state.preview.contentChunks;
        const reduction = applyChunk(state, content(sequence, `C${String(sequence)}`));
        const current = reduction.state.preview.contentChunks;
        if (current.kind !== "segment" || current.previous !== previous) {
          throw new Error("content append 未直接结构共享旧 tail");
        }
        state = reduction.state;
      } else {
        const previous = state.preview.diagnosticThinkingChunks;
        const reduction = applyChunk(state, thinking(sequence, `T${String(sequence)}`));
        const current = reduction.state.preview.diagnosticThinkingChunks;
        if (current.kind !== "segment" || current.previous !== previous) {
          throw new Error("thinking append 未直接结构共享旧 tail");
        }
        state = reduction.state;
      }
    }

    expect(emptyContent).toBe(createWriterPreviewSegments());
    expect(emptyThinking).toBe(createWriterPreviewSegments());
    const contentChunks = materializeWriterPreviewSegments(state.preview.contentChunks);
    const thinkingChunks = materializeWriterPreviewSegments(state.preview.diagnosticThinkingChunks);
    expect(contentChunks).toHaveLength(16_000);
    expect(thinkingChunks).toHaveLength(16_000);
    expect(contentChunks[0]?.sequence).toBe(1);
    expect(contentChunks.at(-1)?.sequence).toBe(31_999);
    expect(thinkingChunks[0]?.sequence).toBe(2);
    expect(thinkingChunks.at(-1)?.sequence).toBe(32_000);
  });
});

describe("reduceWriterStream transport 与 durability 边界", () => {
  it.each<{
    readonly title: string;
    readonly input: WriterStreamInput;
    readonly reception: WriterStreamState["reception"];
    readonly reason: "stream_ended_without_done" | "local_abort";
  }>([
    {
      title: "无 done EOF",
      input: { type: "stream_ended" },
      reception: "ended_without_terminal",
      reason: "stream_ended_without_done"
    },
    {
      title: "本地 abort",
      input: { type: "local_abort" },
      reception: "locally_aborted",
      reason: "local_abort"
    }
  ])("$title 不伪造业务终态，只丢弃 partial 并要求 metadata reconcile", ({ input, reception, reason }) => {
    let state = connectedState();
    state = applyChunk(state, thinking(1, "未完成 thinking")).state;
    state = applyChunk(state, content(2, "未完成 content")).state;

    const reduction = reduceWriterStream(state, input);
    expect(reduction.state).toMatchObject({
      status: "streaming",
      reception,
      terminal: null,
      preview: { disposition: "discarded" }
    });
    expect(reduction.effects).toEqual([
      {
        type: "discard_partial_preview",
        reason,
        hadContent: true,
        hadThinking: true
      },
      {
        type: "reconcile_writer_operation",
        reason,
        metadataOnly: true
      }
    ]);
    expect(JSON.stringify(reduction.effects)).not.toContain("未完成 content");
    expect(JSON.stringify(reduction.effects)).not.toContain("未完成 thinking");
    expect(reduction.effects.every((effect) => effect.type !== "refetch_durable_chapter")).toBe(true);
  });

  it("error 后无 done EOF 仍是结果未知，不从 error 或 parser close 推导 failed", () => {
    let state = connectedState();
    state = applyChunk(state, streamError(1)).state;
    const reduction = reduceWriterStream(state, { type: "stream_ended" });

    expect(reduction.state).toMatchObject({
      status: "streaming",
      reception: "ended_without_terminal",
      terminal: null,
      streamError: { type: "error" }
    });
    expect(reduction.effects).toEqual([
      {
        type: "reconcile_writer_operation",
        reason: "stream_ended_without_done",
        metadataOnly: true
      }
    ]);
  });

  it("done 后正常 EOF/cleanup abort 幂等无 effect，关闭后更高 sequence chunk fail loud", () => {
    const completed = reduceChunks([progress(1, "completed"), doneSucceeded(2, [PRIOR_USAGE_ID])]).state;
    const ended = reduceWriterStream(completed, { type: "stream_ended" });
    expect(ended.state).toBe(completed);
    expect(ended.effects).toEqual([]);
    const aborted = reduceWriterStream(completed, { type: "local_abort" });
    expect(aborted.state).toBe(completed);
    expect(aborted.effects).toEqual([]);

    const unknown = reduceWriterStream(applyChunk(connectedState(), content(1)).state, {
      type: "stream_ended"
    });
    expectReducerFailure(() => applyChunk(unknown.state, content(2, "EOF 后迟到")), "stream_closed");
  });

  it("未 connect 接收/关闭及重复 connect 都以稳定 transition error fail loud", () => {
    const idle = createWriterStreamState();
    expectReducerFailure(() => applyChunk(idle, content(1)), "invalid_transition");
    expectReducerFailure(() => reduceWriterStream(idle, { type: "stream_ended" }), "invalid_transition");
    expectReducerFailure(
      () => reduceWriterStream(connectedState(), { type: "connect" }),
      "invalid_transition"
    );
  });

  it("类型签名保持纯 state/input → state/effects，生产文件不依赖副作用 owner", () => {
    expectTypeOf(reduceWriterStream).returns.toEqualTypeOf<WriterStreamReduction>();
    const source = readFileSync("apps/web/src/features/writer/stream-reducer.ts", "utf8");

    expect(source).not.toMatch(/@tanstack|QueryClient|query-cache|workspace-ui-store/iu);
    expect(source).not.toMatch(/\bfetch\s*\(|\blocalStorage\b|\bindexedDB\b/iu);
    expect(source).not.toMatch(/from\s+["']next\/navigation|\brouter\s*\.|\btoast\s*\(/iu);
  });
});
