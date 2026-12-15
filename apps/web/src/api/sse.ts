/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把成功 SSE 的增量 UTF-8 byte stream 严格解析为 endpoint schema 验证后的 typed event。
 */

import {
  BoundedSseLineFramer,
  SseFramingLimitsSchema,
  SseLineFramingError,
  type SseDecodedLine,
  type SseFramingLimits
} from "@narrative-maestro/shared";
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
  readonly limits: Readonly<SseFramingLimits>;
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
  options: Readonly<ParseSseOptions>
): AsyncGenerator<z.output<TEventSchema>, void, undefined> {
  const limits = SseFramingLimitsSchema.parse(options.limits);
  const reader = stream.getReader();
  const framer = new BoundedSseLineFramer(limits.maxLineBytes);
  const signal = options.signal;
  let dataLines: string[] = [];
  let dataBytes = 0;
  let sourceDone = false;
  let listenerInstalled = false;
  let listenerRemoved = false;
  let readerReleased = false;
  const abortState: { requested: boolean; cause: unknown } = { requested: false, cause: undefined };
  let hasPrimaryError = false;
  let primaryError: unknown;
  let retirementPromise: Promise<CancelSettlement> | undefined;

  const removeAbortListener = (): void => {
    if (listenerRemoved || !listenerInstalled || signal === undefined) return;
    listenerRemoved = true;
    signal.removeEventListener("abort", onAbort);
  };

  const releaseReader = (): CancelSettlement => {
    if (readerReleased) return { failed: false };
    try {
      reader.releaseLock();
      readerReleased = true;
      return { failed: false };
    } catch (error) {
      return { failed: true, error };
    }
  };

  const retireReader = (reason: unknown): Promise<CancelSettlement> => {
    // 先 memoize 再进入 cancel，防止 underlying source 的同步回调重入并启动第二次清理。
    retirementPromise ??= Promise.resolve()
      .then(async (): Promise<CancelSettlement> => {
        removeAbortListener();
        let cancellation: CancelSettlement = { failed: false };
        if (!sourceDone) {
          try {
            await reader.cancel(reason);
          } catch (error) {
            cancellation = { failed: true, error };
          }
        }
        const release = releaseReader();
        return cancellation.failed ? cancellation : release;
      })
      .catch((error: unknown) => {
        const release = releaseReader();
        return release.failed ? release : { failed: true, error };
      });
    return retirementPromise;
  };

  const onAbort = (): void => {
    if (signal === undefined) return;
    abortState.requested = true;
    abortState.cause = signalAbortReason(signal);
    // async generator 可能永远停在 yield；abort 必须自行推进收敛，不能依赖 consumer 再次 next/return。
    void retireReader(abortState.cause);
  };

  const throwIfAbortRequested = (): void => {
    if (abortState.requested) throw abortState.cause;
  };

  const framingLimitExceeded = (message: string): never => {
    throw new SseParserError("malformed_framing", message);
  };

  const completeLine = (line: Readonly<SseDecodedLine>): string | undefined => {
    if (line.text.length === 0) {
      if (dataLines.length === 0) return undefined;
      const data = dataLines.join("\n");
      dataLines = [];
      dataBytes = 0;
      return data;
    }
    if (line.text.startsWith(":")) return undefined;

    const separator = line.text.indexOf(":");
    if (separator === -1 || line.text.slice(0, separator) !== "data") {
      throw new SseParserError("malformed_framing", "SSE event 只允许 data: field、comment 与空行分隔符");
    }
    let valueOffset = separator + 1;
    if (line.text.startsWith(" ", valueOffset)) valueOffset += 1;
    const value = line.text.slice(valueOffset);
    if (dataLines.length >= limits.maxDataLines) {
      framingLimitExceeded("SSE event 的 data 行数超过 endpoint 安全上限");
    }
    // data field 名、冒号与可选单个空格均为 ASCII，故 text offset 与 wire byte offset 在此前缀内相同。
    const valueBytes = line.byteLength - valueOffset;
    const separatorBytes = dataLines.length === 0 ? 0 : 1;
    if (valueBytes + separatorBytes > limits.maxEventDataBytes - dataBytes) {
      framingLimitExceeded("SSE event data 超过 endpoint byte 安全上限");
    }
    dataBytes += valueBytes + separatorBytes;
    dataLines.push(value);
    return undefined;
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
      throwIfAbortRequested();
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
        const finalLine = framer.finish();
        if (finalLine !== undefined) {
          // 只有未遇到行分隔符的尾行可以是字段前缀。完整的同名坏行仍由 completeLine 拒绝。
          if (finalLine.text.length > 0 && "data".startsWith(finalLine.text))
            throw new SseParserError("truncated_event", "SSE stream 在 data 字段内结束");
          const completed = completeLine(finalLine);
          if (completed !== undefined) {
            throwIfAbortRequested();
            yield parseEvent(completed, eventSchema);
          }
        }
        if (dataLines.length > 0) {
          throw new SseParserError("truncated_event", "SSE stream 在 event 空行分隔符之前结束");
        }
        return;
      }

      for (const line of framer.push(read.value)) {
        const completed = completeLine(line);
        if (completed !== undefined) {
          throwIfAbortRequested();
          yield parseEvent(completed, eventSchema);
          // framer 的 generator 仍持有当前 source chunk；abort 必须在请求下一行前取得优先级。
          throwIfAbortRequested();
        }
      }
    }
  } catch (error) {
    hasPrimaryError = true;
    primaryError =
      error instanceof SseLineFramingError
        ? new SseParserError(
            error.incompleteAtEof
              ? "truncated_event"
              : error.reason === "invalid_utf8"
                ? "invalid_utf8"
                : "malformed_framing",
            error.message,
            { cause: error }
          )
        : error;
    throw primaryError;
  } finally {
    const retirement = await retireReader(hasPrimaryError ? primaryError : consumerStoppedReason());
    if (!hasPrimaryError && retirement.failed) {
      throw retirement.error;
    }
  }
}
