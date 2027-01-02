/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按线缆实际字节、方向和阶段核对两种入口，拒绝宽松数字、复合输入和提前结束。
 */

import { Readable, PassThrough, Writable } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  controlLimit,
  encodeWire,
  decodeWire,
  wireReply,
  wireRequest,
  workbenchLimit
} from "../../scripts/cross-machine/managed-service-wire-format.ts";
import { transmitBody, wireBudget, wireReader } from "../../scripts/cross-machine/managed-service-wire-io.ts";
import { z } from "zod";

const signed = { payload: "{}", signature: "a".repeat(86) };
const raw = { controller: signed, native: signed, cross: signed, command: signed };
const bytes = (value: string) => Buffer.from(value);
const request = (size: number) => ({ op: "supply", raw, bytes: size });
const budget = () => wireBudget(new AbortController().signal);
const read = (...parts: Buffer[]) => wireReader(Readable.from(parts)).first(budget().normal.signal);
function connected() {
  const stream = new PassThrough();
  onTestFinished(() => {
    stream.destroy();
  });
  return stream;
}

it("控制帧按 UTF-8 总长计算，前缀和换行均计入 64 KiB", () => {
  const data = "字" + "x".repeat(controlLimit - 14);
  const frame = encodeWire(data);
  expect(frame.byteLength).toBe(65536);
  expect(decodeWire(frame, z.string())).toBe(data);
  expect(() => encodeWire(data + "x")).toThrow();
});
it.each([1, 512 * 1024 * 1024])("原件正整数长度 %i 在边界内", async (size) => {
  const first = encodeWire(request(size));
  const input = connected();
  const result = wireReader(input).first(budget().normal.signal);
  for (const byte of first) input.write(Buffer.of(byte));
  expect((await result).request).toEqual(request(size));
});
it.each(["0", "-1", "1.5", "1.00000000000000001", "1e-3", "536870913", '"12"', "true", "null"])(
  "禁止原件长度 %s",
  async (size) => {
    const frame = encodeWire(request(1))
      .toString()
      .replace('"bytes":1', '"bytes":' + size);
    expect(() => decodeWire(bytes(frame), wireRequest)).toThrow();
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
  const input = connected();
  const reader = wireReader(input);
  const signal = budget().supply.signal;
  input.write(encodeWire(request(3)));
  await reader.first(signal);
  // 源文件按 EOF 截止。实际传送在收件许可后才会打开文件。
  input.write(Buffer.of(10, 0, 255));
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
it.each(["supply", "open", "reserve"])("交互 %s 首帧夹带字节或提前半关闭一律拒绝", async (op) => {
  const frame = encodeWire(op === "supply" ? request(1) : { op, raw });
  const input = connected();
  input.write(Buffer.concat([frame, Buffer.of(1)]));
  await expect(wireReader(input).first(budget().normal.signal)).rejects.toThrow();
  await expect(read(frame)).rejects.toThrow();
});
it.each(["suffix", "partial", "closed", "cancelled"])("网络原件 %s 不得交出末块供发布", async (fault) => {
  const input = connected();
  const cancel = new AbortController();
  const parts = wireReader(input).body(3, cancel.signal, false);
  input.write(Buffer.of(1));
  expect((await parts.next()).value).toEqual(Buffer.of(1));
  if (fault === "suffix") input.write(Buffer.of(2, 3, 4));
  else if (fault === "closed") input.end(Buffer.of(2, 3));
  else if (fault === "partial") input.end();
  else cancel.abort();
  await expect(parts.next()).rejects.toThrow();
});
it.each(["eof", "close", "publish", "partial-eof", "split-before", "split-after", "limit", "over-limit"])(
  "转送尾块未回调时收到 %s，断开立即拒绝且保留正常下一帧",
  async (reply) => {
    const body = connected(),
      input = connected();
    const reader = wireReader(input);
    const window = budget().supply;
    let pause!: (resume: () => void) => void;
    const blocked = new Promise<() => void>((resolve) => {
      pause = resolve;
    });
    const output = new Writable({
      write(_chunk, _encoding, done) {
        pause(done);
      }
    });
    onTestFinished(() => {
      output.destroy();
    });
    body.write(Buffer.of(1));
    const delivery = transmitBody(
      wireReader(body),
      reader,
      output,
      1,
      window.signal,
      false,
      window.check
    ).then(
      () => "sent",
      () => "blocked"
    );
    const resume = await blocked;
    const accepted = ["publish", "split-before", "split-after", "limit"].includes(reply);
    const frame =
      reply === "limit" ? encodeWire("x".repeat(controlLimit - 11)) : encodeWire({ phase: "publish" });
    try {
      if (reply === "eof") input.end();
      else if (reply === "close") input.destroy();
      else if (reply === "partial-eof") input.end(frame.subarray(0, 3));
      else if (reply === "over-limit")
        input.write(Buffer.concat([Buffer.alloc(controlLimit, 65), Buffer.of(10)]));
      else if (reply === "split-before" || reply === "split-after") {
        input.write(frame.subarray(0, 3));
        await turn();
        if (reply === "split-before") input.write(frame.subarray(3));
      } else input.write(frame);
      await turn();
      expect(await Promise.race([delivery, turn("pending")])).toBe(accepted ? "pending" : "blocked");
    } finally {
      resume();
    }
    expect(await delivery).toBe(accepted ? "sent" : "blocked");
    if (reply === "split-after") input.write(frame.subarray(3));
    if (reply === "limit") expect(frame.length).toBe(controlLimit);
    if (accepted) expect(await reader.line(window.signal)).toEqual(frame);
  }
);
it("原件尚有余量时即使只抢发半个帧头，也不得进入应答阶段", async () => {
  const body = connected(),
    input = connected(),
    output = connected();
  const window = budget().supply;
  body.write(Buffer.of(1));
  const transfer = transmitBody(
    wireReader(body),
    wireReader(input),
    output,
    2,
    window.signal,
    false,
    window.check
  ).catch(() => null);
  await turn();
  expect(output.read()).toEqual(Buffer.of(1));
  input.write("NM3");
  await turn();
  expect(await Promise.race([transfer, turn("pending")])).toBeNull();
  expect(output.readableLength).toBe(0);
});
it("网络原件依声明长度结束，任意分片不吞下一次问答", async () => {
  const input = connected();
  const reader = wireReader(input);
  const signal = budget().supply.signal;
  const parts = reader.body(3, signal, false);
  for (const n of [0, 10, 255]) {
    input.write(Buffer.of(n));
    expect((await parts.next()).value).toEqual(Buffer.of(n));
  }
  expect((await parts.next()).done).toBe(true);
  const answer = encodeWire({ proof: signed, remainingMs: 1500 });
  input.write(answer);
  expect(await reader.line(signal)).toEqual(answer);
  reader.clear();
});
it("停机必须有本次随机量，单帧后不接受第二份请求", async () => {
  const stop = encodeWire({ op: "stop", raw, nonce: "f".repeat(64) });
  expect((await read(stop)).request?.op).toBe("stop");
  await expect(read(stop, stop)).rejects.toThrow();
  await expect(read(encodeWire({ op: "stop", raw }))).rejects.toThrow();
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
