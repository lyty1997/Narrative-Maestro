/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按线缆实际字节、方向和阶段核对两种入口，拒绝宽松数字、复合输入和提前结束。
 */

import { Readable, PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import {
  controlLimit,
  encodeWire,
  decodeWire,
  wireReply,
  wireRequest,
  workbenchLimit
} from "../../scripts/cross-machine/managed-service-wire-format.ts";
import { wireBudget, wireReader } from "../../scripts/cross-machine/managed-service-wire-io.ts";
import { z } from "zod";

const signed = { payload: "{}", signature: "a".repeat(86) };
const raw = { controller: signed, native: signed, cross: signed, command: signed };
const bytes = (value: string) => Buffer.from(value);
const request = (size: number) => ({ op: "supply", raw, bytes: size });
const budget = () => wireBudget(new AbortController().signal);
const read = (...parts: Buffer[]) => wireReader(Readable.from(parts)).first(budget().normal.signal);

it("控制帧按 UTF-8 总长计算，前缀和换行均计入 64 KiB", () => {
  const data = "字" + "x".repeat(controlLimit - 14);
  const frame = encodeWire(data);
  expect(frame.byteLength).toBe(65536);
  expect(decodeWire(frame, z.string())).toBe(data);
  expect(() => encodeWire(data + "x")).toThrow();
});
it.each([1, 512 * 1024 * 1024])("原件正整数长度 %i 在边界内", async (size) => {
  const first = encodeWire(request(size));
  expect((await read(...Array.from(first, (n) => Buffer.of(n)))).request).toEqual(request(size));
});
it.each(["0", "-1", "1.5", "1.00000000000000001", "1e-3", "536870913", '"12"', "true", "null"])(
  "禁止原件长度 %s",
  async (size) => {
    const frame = encodeWire(request(1))
      .toString()
      .replace('"bytes":1', '"bytes":' + size);
    await expect(read(bytes(frame))).rejects.toThrow();
  }
);
const example = encodeWire(request(workbenchLimit)).toString();
it.each([
  example.trimEnd(),
  example.replace("\n", "\r\n"),
  example.replace("NM348/1 ", "NM348/2 "),
  example.replace('"op":', '"\\u006fp":"supply","op":'),
  example.replace('"op":', '"path":"x","op":'),
  example.replace("supply", "open"),
  "\ufeff" + example,
  JSON.stringify(raw) + example,
  JSON.stringify(raw) + JSON.stringify(raw)
])("拒绝缺结束、重复、拼接及非封闭的首帧 %#", async (frame) => {
  await expect(read(bytes(frame))).rejects.toThrow();
});

it("首行和原件任意分片，未看到正常 EOF 时不得交出最后一块", async () => {
  const input = new PassThrough();
  input.write(Buffer.concat([encodeWire(request(3)), Buffer.of(10, 0, 255)]));
  const reader = wireReader(input);
  const signal = budget().supply.signal;
  await reader.first(signal);
  const parts = reader.body(3, signal);
  const mark = vi.fn();
  const next = parts.next().then((item) => {
    mark();
    return item;
  });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(mark).not.toHaveBeenCalled();
  input.end();
  expect((await next).value).toEqual(Buffer.of(10, 0, 255));
  expect((await parts.next()).done).toBe(true);
});
it.each(["stage", "start", "check", "finish"])("收存结果不能替代 %s 回执", (op) => {
  const frame = encodeWire({ candidate: "a".repeat(64), fresh: true });
  expect(() => wireReply(z.enum(["stage", "start", "check", "finish"]).parse(op), frame)).toThrow();
});
it("问答时不得在首帧后预塞下一帧，独立核对只收单帧到 EOF", async () => {
  const stage = encodeWire({ op: "stage", raw });
  await expect(read(Buffer.concat([stage, stage]))).rejects.toThrow();
  await expect(read(encodeWire({ op: "check", raw, nonce: "d".repeat(64) }), stage)).rejects.toThrow();
  expect(() => decodeWire(stage, wireRequest)).not.toThrow();
});
it("模拟慢读与事件循环阻塞，解析完成也不能重置 30 秒和 5 分钟窗口", () => {
  const clock = vi.spyOn(performance, "now");
  try {
    clock.mockReturnValue(0);
    const times = budget();
    clock.mockReturnValue(30_000);
    expect(() => {
      times.normal.check();
    }).toThrow();
    expect(() => {
      times.supply.check();
    }).not.toThrow();
    clock.mockReturnValue(300_000);
    expect(() => {
      times.supply.check();
    }).toThrow();
  } finally {
    clock.mockRestore();
  }
});
