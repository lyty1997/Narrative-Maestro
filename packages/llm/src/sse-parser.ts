/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以受限缓冲解析 provider 的 data-only SSE，并确保 reader 在成功或失败后释放。
 */

const MAX_SSE_LINE_CHARACTERS = 1_048_576;
const MAX_SSE_EVENT_CHARACTERS = 1_048_576;
const MAX_SSE_DATA_LINES = 4_096;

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
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let dataLines: string[] = [];
  let dataCharacters = 0;

  const dispatch = async (): Promise<void> => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    dataCharacters = 0;
    await onData(data);
  };

  const processLine = async (line: string): Promise<void> => {
    if (line.length === 0) {
      await dispatch();
      return;
    }
    if (line.startsWith(":")) return;

    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    if (field !== "data") return;
    let value = separator === -1 ? "" : line.slice(separator + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (dataLines.length >= MAX_SSE_DATA_LINES) {
      throw new SseParseError("provider SSE event 的 data 行数超过安全上限");
    }
    dataCharacters += value.length + (dataLines.length === 0 ? 0 : 1);
    if (dataCharacters > MAX_SSE_EVENT_CHARACTERS) {
      throw new SseParseError("provider SSE event 超过 1 MiB 安全上限");
    }
    dataLines.push(value);
  };

  const drainLines = async (atEof: boolean): Promise<void> => {
    while (pending.length > 0) {
      let delimiterIndex = -1;
      let delimiterLength = 0;
      for (let index = 0; index < pending.length; index += 1) {
        const char = pending[index];
        if (char === "\n") {
          delimiterIndex = index;
          delimiterLength = 1;
          break;
        }
        if (char === "\r") {
          if (!atEof && index === pending.length - 1) return;
          delimiterIndex = index;
          delimiterLength = pending[index + 1] === "\n" ? 2 : 1;
          break;
        }
      }

      if (delimiterIndex === -1) {
        if (pending.length > MAX_SSE_LINE_CHARACTERS) {
          throw new SseParseError("provider SSE line 超过 1 MiB 安全上限");
        }
        if (atEof) {
          const finalLine = pending;
          pending = "";
          await processLine(finalLine);
        }
        return;
      }

      const line = pending.slice(0, delimiterIndex);
      if (line.length > MAX_SSE_LINE_CHARACTERS) {
        throw new SseParseError("provider SSE line 超过 1 MiB 安全上限");
      }
      pending = pending.slice(delimiterIndex + delimiterLength);
      await processLine(line);
    }
  };

  try {
    let read = await reader.read();
    while (!read.done) {
      try {
        pending += decoder.decode(read.value, { stream: true });
      } catch (error) {
        throw new SseParseError("provider SSE 包含非法 UTF-8", { cause: error });
      }
      await drainLines(false);
      read = await reader.read();
    }
    try {
      pending += decoder.decode();
    } catch (error) {
      throw new SseParseError("provider SSE 包含不完整 UTF-8", { cause: error });
    }
    await drainLines(true);
    await dispatch();
  } catch (error) {
    try {
      await reader.cancel(error);
    } catch {
      // 保留首个解析 / observer 错误；reader.cancel 的次生错误不能覆盖根因。
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}
