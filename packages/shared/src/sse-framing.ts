/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供跨浏览器与 provider 复用的有界 UTF-8 SSE 行 framing 基元。
 */

import { z } from "zod";

const CR = 0x0d;
const LF = 0x0a;
const INITIAL_BUFFER_BYTES = 1_024;
const MAX_CONFIGURED_LINE_BYTES = 64 * 1_048_576;
const MAX_CONFIGURED_EVENT_DATA_BYTES = 64 * 1_048_576;
const MAX_CONFIGURED_DATA_LINES = 65_536;

export const SseFramingLimitsSchema = z
  .object({
    maxLineBytes: z.number().int().positive().max(MAX_CONFIGURED_LINE_BYTES),
    maxEventDataBytes: z.number().int().positive().max(MAX_CONFIGURED_EVENT_DATA_BYTES),
    maxDataLines: z.number().int().positive().max(MAX_CONFIGURED_DATA_LINES)
  })
  .strict();
export interface SseFramingLimits {
  readonly maxLineBytes: number;
  readonly maxEventDataBytes: number;
  readonly maxDataLines: number;
}

export type SseLineFramingFailure = "invalid_utf8" | "line_too_large" | "framer_closed";

export class SseLineFramingError extends Error {
  override readonly name = "SseLineFramingError";
  readonly reason: SseLineFramingFailure;
  readonly incompleteAtEof: boolean;

  constructor(
    reason: SseLineFramingFailure,
    message: string,
    options?: ErrorOptions & { incompleteAtEof?: boolean }
  ) {
    super(message, options);
    this.reason = reason;
    this.incompleteAtEof = options?.incompleteAtEof === true;
  }
}

export interface SseDecodedLine {
  readonly text: string;
  readonly byteLength: number;
}

/**
 * 只拥有“bytes → UTF-8 line”状态；data field、event dispatch 与 EOF 业务语义由调用层决定。
 * buffer 几何扩容且不超过 maxLineBytes，输入前缀只扫描、复制一次。
 */
export class BoundedSseLineFramer {
  readonly #maxLineBytes: number;
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  #buffer = new Uint8Array(0);
  #length = 0;
  #skipLeadingLf = false;
  #firstLine = true;
  #finished = false;

  constructor(maxLineBytes: number) {
    if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1 || maxLineBytes > MAX_CONFIGURED_LINE_BYTES) {
      throw new TypeError("SSE maxLineBytes 必须是 1 至 64 MiB 的安全整数");
    }
    this.#maxLineBytes = maxLineBytes;
  }

  *push(chunk: Uint8Array): Generator<SseDecodedLine, void, undefined> {
    if (this.#finished) {
      throw new SseLineFramingError("framer_closed", "SSE line framer 已完成，不能继续 push");
    }

    let segmentStart = 0;
    if (this.#skipLeadingLf && chunk.byteLength > 0) {
      this.#skipLeadingLf = false;
      if (chunk[0] === LF) segmentStart = 1;
    }

    for (let index = segmentStart; index < chunk.byteLength; index += 1) {
      const byte = chunk[index];
      if (byte !== CR && byte !== LF) {
        if (index - segmentStart >= this.#maxLineBytes - this.#length) {
          throw new SseLineFramingError("line_too_large", "SSE line 超过 byte 安全上限");
        }
        continue;
      }

      this.#append(chunk, segmentStart, index);
      yield this.#takeLine();

      if (byte === CR) {
        if (chunk[index + 1] === LF) {
          index += 1;
        } else if (index === chunk.byteLength - 1) {
          this.#skipLeadingLf = true;
        }
      }
      segmentStart = index + 1;
    }

    this.#append(chunk, segmentStart, chunk.byteLength);
  }

  finish(): SseDecodedLine | undefined {
    if (this.#finished) {
      throw new SseLineFramingError("framer_closed", "SSE line framer 只能 finish 一次");
    }
    this.#finished = true;
    return this.#length === 0 ? undefined : this.#takeLine();
  }

  #append(chunk: Uint8Array, start: number, end: number): void {
    const additionalBytes = end - start;
    if (additionalBytes === 0) return;
    if (additionalBytes > this.#maxLineBytes - this.#length) {
      throw new SseLineFramingError("line_too_large", "SSE line 超过 byte 安全上限");
    }
    const requiredBytes = this.#length + additionalBytes;
    this.#ensureCapacity(requiredBytes);
    this.#buffer.set(chunk.subarray(start, end), this.#length);
    this.#length = requiredBytes;
  }

  #ensureCapacity(requiredBytes: number): void {
    if (requiredBytes <= this.#buffer.byteLength) return;
    let nextCapacity =
      this.#buffer.byteLength === 0
        ? Math.min(INITIAL_BUFFER_BYTES, this.#maxLineBytes)
        : this.#buffer.byteLength;
    while (nextCapacity < requiredBytes) {
      nextCapacity = Math.min(this.#maxLineBytes, nextCapacity * 2);
    }
    const next = new Uint8Array(nextCapacity);
    next.set(this.#buffer.subarray(0, this.#length));
    this.#buffer = next;
  }

  #takeLine(): SseDecodedLine {
    let byteLength = this.#length;
    let text: string;
    let flushing = false;
    try {
      // 仅 EOF 尾行分两步解码。非法字节在第一步抛错，合法但缺续字节的前缀只在 flush 时抛错。
      text = this.#decoder.decode(this.#buffer.subarray(0, byteLength), { stream: this.#finished });
      if (this.#finished) {
        flushing = true;
        text += this.#decoder.decode();
      }
    } catch (error) {
      throw new SseLineFramingError("invalid_utf8", "SSE line 包含非法或不完整 UTF-8", {
        cause: error,
        incompleteAtEof: flushing
      });
    }
    this.#length = 0;
    if (this.#firstLine) {
      this.#firstLine = false;
      if (text.startsWith("\uFEFF")) {
        text = text.slice(1);
        byteLength -= 3;
      }
    }
    return { text, byteLength };
  }
}
