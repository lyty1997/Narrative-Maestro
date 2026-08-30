/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把成功 SSE 的增量 UTF-8 byte stream 严格解析为 endpoint schema 验证后的 typed event。
 */

import type { z } from "zod";

export type SseParserFailure =
  "invalid_utf8" | "malformed_framing" | "malformed_json" | "invalid_event" | "truncated_event";

export class SseParserError extends Error {
  override readonly name = "SseParserError";
  readonly reason: SseParserFailure;

  constructor(reason: SseParserFailure, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}

export interface ParseSseOptions {
  readonly signal?: AbortSignal;
}

interface CancelSettlement {
  readonly failed: boolean;
  readonly error?: unknown;
}

function consumerStoppedReason(): DOMException {
  return new DOMException("SSE consumer stopped before the source reached EOF", "AbortError");
}

function signalAbortReason(signal: AbortSignal): unknown {
  return signal.reason === undefined ? consumerStoppedReason() : signal.reason;
}

function parseEvent<TEventSchema extends z.ZodType>(
  data: string,
  eventSchema: TEventSchema
): z.output<TEventSchema> {
  let candidate: unknown;
  try {
    candidate = JSON.parse(data) as unknown;
  } catch (error) {
    throw new SseParserError("malformed_json", "SSE data payload 不是合法 JSON", { cause: error });
  }

  let result: z.ZodSafeParseResult<z.output<TEventSchema>>;
  try {
    result = eventSchema.safeParse(candidate);
  } catch (error) {
    throw new SseParserError("invalid_event", "SSE endpoint event schema 校验异常", { cause: error });
  }
  if (!result.success) {
    throw new SseParserError("invalid_event", "SSE data payload 不符合 endpoint event schema", {
      cause: result.error
    });
  }
  return result.data;
}

/**
 * 只接受内部 API 已冻结的 data-only SSE framing。调用方提前结束或 AbortSignal 触发时，
 * 必须等待 source cancel 收敛后才释放 reader；source/read/schema 的首个错误始终保持为主错误。
 */
export async function* parseSse<TEventSchema extends z.ZodType>(
  stream: ReadableStream<Uint8Array>,
  eventSchema: TEventSchema,
  options: Readonly<ParseSseOptions> = {}
): AsyncGenerator<z.output<TEventSchema>, void, undefined> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const signal = options.signal;
  let pending = "";
  let dataLines: string[] = [];
  let sourceDone = false;
  let listenerInstalled = false;
  const abortState: { requested: boolean; cause: unknown } = { requested: false, cause: undefined };
  let hasPrimaryError = false;
  let primaryError: unknown;
  let cancelPromise: Promise<CancelSettlement> | undefined;

  const startCancel = (reason: unknown): Promise<CancelSettlement> => {
    cancelPromise ??= reader.cancel(reason).then(
      () => ({ failed: false }),
      (error: unknown) => ({ failed: true, error })
    );
    return cancelPromise;
  };

  const onAbort = (): void => {
    if (signal === undefined) return;
    abortState.requested = true;
    abortState.cause = signalAbortReason(signal);
    if (!sourceDone) void startCancel(abortState.cause);
  };

  const throwIfAbortRequested = (): void => {
    if (abortState.requested) throw abortState.cause;
  };

  const completeLine = (line: string): string | undefined => {
    if (line.length === 0) {
      if (dataLines.length === 0) return undefined;
      const data = dataLines.join("\n");
      dataLines = [];
      return data;
    }
    if (line.startsWith(":")) return undefined;

    const separator = line.indexOf(":");
    if (separator === -1 || line.slice(0, separator) !== "data") {
      throw new SseParserError("malformed_framing", "SSE event 只允许 data: field、comment 与空行分隔符");
    }
    let value = line.slice(separator + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLines.push(value);
    return undefined;
  };

  const drainLines = function* (atEof: boolean): Generator<string, void, undefined> {
    while (pending.length > 0) {
      let delimiterIndex = -1;
      let delimiterLength = 0;
      for (let index = 0; index < pending.length; index += 1) {
        const character = pending[index];
        if (character === "\n") {
          delimiterIndex = index;
          delimiterLength = 1;
          break;
        }
        if (character === "\r") {
          if (!atEof && index === pending.length - 1) return;
          delimiterIndex = index;
          delimiterLength = pending[index + 1] === "\n" ? 2 : 1;
          break;
        }
      }

      if (delimiterIndex === -1) {
        if (!atEof) return;
        const finalLine = pending;
        pending = "";
        const completed = completeLine(finalLine);
        if (completed !== undefined) yield completed;
        return;
      }

      const line = pending.slice(0, delimiterIndex);
      pending = pending.slice(delimiterIndex + delimiterLength);
      const completed = completeLine(line);
      if (completed !== undefined) yield completed;
    }
  };

  try {
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        listenerInstalled = true;
      }
    }

    throwIfAbortRequested();

    for (;;) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch (error) {
        throwIfAbortRequested();
        throw error;
      }
      throwIfAbortRequested();

      if (read.done) {
        sourceDone = true;
        try {
          pending += decoder.decode();
        } catch (error) {
          throw new SseParserError("invalid_utf8", "SSE stream 以不完整 UTF-8 结尾", { cause: error });
        }
        for (const data of drainLines(true)) {
          throwIfAbortRequested();
          yield parseEvent(data, eventSchema);
        }
        if (dataLines.length > 0) {
          throw new SseParserError("truncated_event", "SSE stream 在 event 空行分隔符之前结束");
        }
        return;
      }

      try {
        pending += decoder.decode(read.value, { stream: true });
      } catch (error) {
        throw new SseParserError("invalid_utf8", "SSE stream 包含非法 UTF-8", { cause: error });
      }
      for (const data of drainLines(false)) {
        throwIfAbortRequested();
        yield parseEvent(data, eventSchema);
      }
    }
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
    throw error;
  } finally {
    if (listenerInstalled && signal !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }

    let cancellation: CancelSettlement | undefined;
    try {
      if (!sourceDone) {
        cancellation = await startCancel(hasPrimaryError ? primaryError : consumerStoppedReason());
      }
    } finally {
      reader.releaseLock();
    }
    if (!hasPrimaryError && cancellation?.failed === true) {
      throw cancellation.error;
    }
  }
}
