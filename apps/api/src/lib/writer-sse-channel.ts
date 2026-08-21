/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供与后台 Writer 任务解耦的 SSE 响应通道。
 */

const KEEP_ALIVE_INTERVAL_MS = 30_000;

export interface WriterSseResponseHeaders {
  readonly requestId: string;
  readonly traceId: string;
}

export interface WriterSseChannel {
  readonly response: Response;
  readonly send: (wireChunk: string) => void;
  readonly close: () => void;
}

/**
 * ReadableStream.cancel 只 detach 下游：这里没有任务 AbortSignal，也不会把浏览器断线传回 Writer service。
 * 后台任务的取消权只属于进程 shutdown / 租约 owner 丢失等业务执行层。
 */
export function createWriterSseChannel(headers: Readonly<WriterSseResponseHeaders>): WriterSseChannel {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let detached = false;
  let closed = false;
  let keepAlive: ReturnType<typeof setInterval> | undefined;

  const stopKeepAlive = (): void => {
    if (keepAlive === undefined) return;
    clearInterval(keepAlive);
    keepAlive = undefined;
  };
  const detach = (): void => {
    detached = true;
    stopKeepAlive();
  };
  const enqueue = (text: string): void => {
    if (detached || closed || controller === undefined) return;
    try {
      controller.enqueue(encoder.encode(text));
    } catch {
      detach();
    }
  };

  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      keepAlive = setInterval(() => {
        enqueue(": keep-alive\n\n");
      }, KEEP_ALIVE_INTERVAL_MS);
      keepAlive.unref();
    },
    cancel() {
      detach();
    }
  });

  const response = new Response(body, {
    status: 200,
    headers: {
      "cache-control": "no-cache",
      connection: "keep-alive",
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
      "x-request-id": headers.requestId,
      "x-trace-id": headers.traceId
    }
  });

  return {
    response,
    send: enqueue,
    close: () => {
      if (closed) return;
      closed = true;
      stopKeepAlive();
      if (detached || controller === undefined) return;
      try {
        controller.close();
      } catch {
        detach();
      }
    }
  };
}
