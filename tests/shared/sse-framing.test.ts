/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证共享 SSE byte line framer 的单遍边界、UTF-8 与 CR/LF 分片语义。
 */

import { describe, expect, it } from "vitest";

import { BoundedSseLineFramer, SseLineFramingError } from "@narrative-maestro/shared";

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe("BoundedSseLineFramer", () => {
  it("跨每个 byte 的 LF/CRLF/CR 边界只产出一次对应 line", () => {
    const framer = new BoundedSseLineFramer(16);
    const lines: string[] = [];
    for (const byte of bytes("甲\r\n乙\r丙\n")) {
      for (const line of framer.push(Uint8Array.of(byte))) lines.push(line.text);
    }

    expect(lines).toEqual(["甲", "乙", "丙"]);
    expect(framer.finish()).toBeUndefined();
  });

  it("line bytes 恰好等于上限允许，+1 在复制完整巨型 chunk 前失败", () => {
    const exact = new BoundedSseLineFramer(8);
    expect([...exact.push(bytes("1234"))]).toEqual([]);
    expect([...exact.push(bytes("5678\n"))]).toEqual([{ text: "12345678", byteLength: 8 }]);
    expect(exact.finish()).toBeUndefined();

    const oversized = new BoundedSseLineFramer(8);
    const giantChunk = new Uint8Array(1_048_576).fill(0x61);
    expect(() => [...oversized.push(giantChunk)]).toThrow(
      expect.objectContaining({ name: "SseLineFramingError", reason: "line_too_large" })
    );
  });

  it("按 UTF-8 wire bytes 而不是 UTF-16 string.length 计数", () => {
    const exact = new BoundedSseLineFramer(3);
    expect([...exact.push(bytes("中\n"))]).toEqual([{ text: "中", byteLength: 3 }]);

    const tooSmall = new BoundedSseLineFramer(2);
    expect(() => [...tooSmall.push(bytes("中\n"))]).toThrow(
      expect.objectContaining({ reason: "line_too_large" })
    );
  });

  it.each([
    ["delimiter 前非法序列", new Uint8Array([0xc3, 0x28, 0x0a]), "push"],
    ["EOF 不完整序列", new Uint8Array([0xe4, 0xb8]), "finish"]
  ] as const)("%s fatal UTF-8 fail loud", (_label, input, phase) => {
    const framer = new BoundedSseLineFramer(16);

    expect(() => {
      const lines = [...framer.push(input)];
      if (phase === "finish") lines.push(framer.finish() ?? { text: "", byteLength: 0 });
    }).toThrow(SseLineFramingError);
  });

  it("只剥除 stream 开头 BOM，并让 EOF partial line 保留真实 byteLength", () => {
    const framer = new BoundedSseLineFramer(32);
    const first = [...framer.push(bytes("\uFEFFdata\n\uFEFFtail"))];

    expect(first).toEqual([{ text: "data", byteLength: 4 }]);
    expect(framer.finish()).toEqual({ text: "\uFEFFtail", byteLength: 7 });
  });
});
