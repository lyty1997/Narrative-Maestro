/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以受限缓冲解析 provider 的 data-only SSE，并确保 reader 在成功或失败后释放。
 */

import {
  BoundedSseLineFramer,
  SseLineFramingError,
  type SseDecodedLine,
  type SseFramingLimits
} from "@narrative-maestro/shared";

const MAX_SSE_EVENT_DATA_BYTES = 1_048_576;
const PROVIDER_SSE_LIMITS: Readonly<SseFramingLimits> = Object.freeze({
  maxLineBytes: MAX_SSE_EVENT_DATA_BYTES + 6,
  maxEventDataBytes: MAX_SSE_EVENT_DATA_BYTES,
  maxDataLines: 4_096
});

export type SseDataHandler = (data: string) => void | Promise<void>;

export class SseParseError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SseParseError";
  }
}

export async function consumeSseData(
  body: ReadableStream<Uint8Array>,
  onData: SseDataHandler
): Promise<void> {
  const reader = body.getReader();
  const framer = new BoundedSseLineFramer(PROVIDER_SSE_LIMITS.maxLineBytes);
  let dataLines: string[] = [];
  let dataBytes = 0;

  const dispatch = async (): Promise<void> => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    dataBytes = 0;
    await onData(data);
  };

  const processLine = async (line: Readonly<SseDecodedLine>): Promise<void> => {
    if (line.text.length === 0) {
      await dispatch();
      return;
    }
    if (line.text.startsWith(":")) return;

    const separator = line.text.indexOf(":");
    const field = separator === -1 ? line.text : line.text.slice(0, separator);
    if (field !== "data") return;
    let valueOffset = separator === -1 ? line.text.length : separator + 1;
    if (line.text.startsWith(" ", valueOffset)) valueOffset += 1;
    const value = line.text.slice(valueOffset);
    if (dataLines.length >= PROVIDER_SSE_LIMITS.maxDataLines) {
      throw new SseParseError("provider SSE event 的 data 行数超过安全上限");
    }
    const valueBytes = line.byteLength - valueOffset;
    const separatorBytes = dataLines.length === 0 ? 0 : 1;
    if (valueBytes + separatorBytes > PROVIDER_SSE_LIMITS.maxEventDataBytes - dataBytes) {
      throw new SseParseError("provider SSE event 超过 1 MiB 安全上限");
    }
    dataBytes += valueBytes + separatorBytes;
    dataLines.push(value);
  };

  try {
    let read = await reader.read();
    while (!read.done) {
      for (const line of framer.push(read.value)) {
        await processLine(line);
      }
      read = await reader.read();
    }
    const finalLine = framer.finish();
    if (finalLine !== undefined) await processLine(finalLine);
    await dispatch();
  } catch (error) {
    const primaryError =
      error instanceof SseLineFramingError ? new SseParseError(error.message, { cause: error }) : error;
    try {
      await reader.cancel(primaryError);
    } catch {
      // 保留首个解析 / observer 错误；reader.cancel 的次生错误不能覆盖根因。
    }
    throw primaryError;
  } finally {
    reader.releaseLock();
  }
}
