/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 provider SSE parser 的有界 framing、碎片化扫描与 reader 资源收敛。
 */

import { describe, expect, it, vi } from "vitest";

import { consumeSseData } from "../../packages/llm/src/sse-parser.ts";

const SSE_EVENT_DATA_LIMIT_BYTES = 1_048_576;
const SSE_LINE_LIMIT_BYTES = SSE_EVENT_DATA_LIMIT_BYTES + 6;
const SSE_DATA_LINE_LIMIT = 4_096;

function streamFromText(
  text: string,
  options: Readonly<{
    fragmentCharacters?: number;
    close?: boolean;
    cancel?: (reason: unknown) => void | Promise<void>;
  }> = {}
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const fragmentCharacters = options.fragmentCharacters ?? text.length;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < text.length; offset += fragmentCharacters) {
        controller.enqueue(encoder.encode(text.slice(offset, offset + fragmentCharacters)));
      }
      if (options.close !== false) controller.close();
    },
    cancel(reason) {
      return options.cancel?.(reason);
    }
  });
}

describe("consumeSseData framing limits", () => {
  it("碎片化 line 恰好达到上限仍单遍收敛并继续消费 event", async () => {
    const exactComment = `:${"x".repeat(SSE_LINE_LIMIT_BYTES - 1)}`;
    const stream = streamFromText(`${exactComment}\ndata: {"ok":true}\n\n`, {
      fragmentCharacters: 1_024
    });
    const events: string[] = [];

    await consumeSseData(stream, (data) => {
      events.push(data);
    });

    expect(events).toEqual(['{"ok":true}']);
    expect(stream.locked).toBe(false);
  });

  it.each([
    ["line", `:${"x".repeat(SSE_LINE_LIMIT_BYTES)}`],
    [
      "event",
      `data: ${"x".repeat(SSE_EVENT_DATA_LIMIT_BYTES / 2)}\ndata: ${"x".repeat(
        SSE_EVENT_DATA_LIMIT_BYTES / 2
      )}\n`
    ],
    ["data line count", `${"data:\n".repeat(SSE_DATA_LINE_LIMIT + 1)}\n`]
  ] as const)("%s 超限会停止 buffering、cancel source 并释放 lock", async (_label, wire) => {
    const cancel = vi.fn();
    const stream = streamFromText(wire, { close: false, cancel });

    await expect(consumeSseData(stream, () => undefined)).rejects.toMatchObject({
      name: "SseParseError"
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("data line 数恰好达到上限不会被 framing limit 提前拒绝", async () => {
    const stream = streamFromText(`${"data:\n".repeat(SSE_DATA_LINE_LIMIT)}\n`);
    const events: string[] = [];

    await consumeSseData(stream, (data) => {
      events.push(data);
    });

    expect(events).toEqual(["\n".repeat(SSE_DATA_LINE_LIMIT - 1)]);
    expect(stream.locked).toBe(false);
  });

  it("event 字符数恰好达到上限仍会完整交给 handler", async () => {
    const wire = `data: ${"x".repeat(SSE_EVENT_DATA_LIMIT_BYTES)}\n\n`;
    const stream = streamFromText(wire);
    const events: string[] = [];

    await consumeSseData(stream, (data) => {
      events.push(data);
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toHaveLength(SSE_EVENT_DATA_LIMIT_BYTES);
    expect(stream.locked).toBe(false);
  });
});
