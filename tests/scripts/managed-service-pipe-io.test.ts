/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对本机私有管道的字节边界、原号顺序、反压、取消和封存前后的拒绝行为。
 */
import { PassThrough, Writable } from "node:stream";
import { expect, it, onTestFinished } from "vitest";
import { privateFrames } from "../../scripts/cross-machine/managed-service-pipe-io.ts";
import { servePreparation } from "../../scripts/cross-machine/managed-service-pipe-preparer.ts";
import { digest } from "../../scripts/native/package.ts";

function pair(worker = true, output: Writable = new PassThrough()) {
  const stop = new AbortController();
  const input = new PassThrough();
  const wire = privateFrames({ input, output }, stop.signal, worker);
  onTestFinished(() => {
    stop.abort();
  });
  return { input, output, wire, stop };
}
it.each([1, 2, 7, 256, 32768])("按 %i 字节切分 UTF-8 完整文档仍按一次接收", async (size) => {
  const { input, wire } = pair(false);
  const value = { n: 1, value: "微秒".repeat(12500) };
  const data = Buffer.from(JSON.stringify(value) + "\n");
  const result = wire.read();
  for (let i = 0; i < data.length; i += size) input.write(data.subarray(i, i + size));
  expect(await result).toEqual(value);
});
it.each([
  ["少换行", Buffer.from("{}")],
  ["空行", Buffer.from("\n")],
  ["重复字段", Buffer.from('{"n":2,"n":1}\n')],
  ["等价转义", Buffer.from('{"\\u006e":2,"n":1}\n')],
  ["拼接", Buffer.from("{}\n{}\n")],
  ["尾随", Buffer.from("{}\n ")],
  ["非法 UTF-8", Buffer.from([34, 0xcc, 34, 10])],
  ["BOM", Buffer.from("\uFEFF{}\n")],
  ["超界", Buffer.from('"' + "x".repeat(4094) + '"\n')]
] as const)("拒绝 %s 并收回两条流", async (_, payload) => {
  const { input, wire, output } = pair();
  const reply = wire.read();
  input.end(payload);
  await expect(reply).rejects.toThrow();
  expect(input.destroyed && output.destroyed && wire.signal.aborted).toBe(true);
});
it("输入恰到小帧上限可以处理，响应越过独立大帧上限则整轮停止", async () => {
  const small = pair();
  const limit = "x".repeat(4093);
  const answer = small.wire.read();
  small.input.write(JSON.stringify(limit) + "\n");
  expect(await answer).toBe(limit);
  const large = pair(false);
  const bad = large.wire.read();
  large.input.write(Buffer.alloc(2 * 1024 * 1024 + 4097, 32));
  await expect(bad).rejects.toThrow();
  expect(large.output.destroyed).toBe(true);
});
it("先写入异步回执或重复应答都不能推进下一步", async () => {
  const early = pair(false);
  early.input.write("{}\n");
  expect(early.wire.signal.aborted).toBe(true);
  const duplicate = pair(false);
  const first = duplicate.wire.read();
  duplicate.input.write("{}\n");
  expect(await first).toEqual({});
  duplicate.input.write("{}\n");
  expect(duplicate.wire.signal.aborted).toBe(true);
});
it("对端不读时取消，未完成的写和读均结束，迟到写错误不能复活", async () => {
  let late!: (error: Error) => void;
  const output = new Writable({
    write(_b, _enc, done) {
      late = done;
    }
  });
  const { stop, wire } = pair(false, output);
  const waiting = Promise.allSettled([wire.read(), wire.send({ n: 1 })]);
  stop.abort();
  expect((await waiting).map((x) => x.status)).toEqual(["rejected", "rejected"]);
  late(Error("closed"));
  expect(output.destroyed).toBe(true);
});
it("最后应答后必须正常结束，未收到 EOF 停止时仍然拒绝", async () => {
  const { input, stop, wire } = pair(false);
  const result = wire.read(true);
  input.write("{}\n");
  expect(await result).toEqual({});
  const finishing = wire.end();
  stop.abort();
  await expect(finishing).rejects.toThrow();
});
const run = "a".repeat(24);
const pin = { run, request: digest("request"), start: digest("start") };
const launch = {
  run,
  build: "windows",
  round: 1,
  scenario: "pairing",
  candidate: digest("candidate"),
  pack: digest("package")
};
const job = {
  run,
  pack: { build: "windows", round: 1, sha256: launch.pack },
  a: { account: "018f9876-1200-7000-8100-000000000001", tenant: "018f9876-1200-7000-8200-000000000001" },
  b: { account: "018f9876-1200-7000-8100-000000000002", tenant: "018f9876-1200-7000-8200-000000000002" }
};
const prepare = { ...pin, phase: "prepare", launch, previous: null };
const inspect = { ...pin, job: digest(JSON.stringify(job)), phase: "disabled", retire: digest("retire") };
const stamp = { count: 2, original: digest("original"), reference: digest("reference") };
const audit = { run, production: true, workbench: true, charged: 0, unresolved: 0 };
it.each([
  ["抢先封存", 2, { ...inspect, phase: "archive", stamp }],
  ["抢先回收", 2, { ...inspect, phase: "release", stamp, collect: digest("collect"), audit }],
  ["重复准备", 2, prepare],
  ["换号", 2, { ...inspect, run: "e".repeat(24) }],
  ["换摘要", 2, { ...inspect, request: digest("other") }],
  ["换启动", 2, { ...inspect, start: digest("other") }],
  ["换任务", 2, { ...inspect, job: digest("other") }],
  ["额外字段", 2, { ...inspect, extra: true }],
  ["跳步", 3, inspect],
  ["重复序号", 1, inspect]
] as const)("独立准备端拒绝 %s，不能靠受管端预检替代", async (_, n, command) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const control = new AbortController();
  onTestFinished(() => {
    control.abort();
  });
  const observed: string[] = [];
  const request = servePreparation({ input, output }, control.signal, {
    history: () => undefined,
    provision() {
      observed.push("prepared");
      return Promise.resolve(job);
    },
    inventory: () => Promise.resolve({ run, inventory: "3/1/4", engine: true, marker: true }),
    disabled() {
      observed.push("disabled");
      return Promise.resolve([]);
    },
    save() {
      observed.push("saved");
    },
    audit() {
      observed.push("audited");
      return Promise.resolve(audit);
    },
    release() {
      observed.push("released");
      return Promise.resolve();
    }
  });
  const seen = new Promise<void>((resolve) =>
    output.once("data", () => {
      resolve();
    })
  );
  input.write(JSON.stringify({ n: 1, command: prepare }) + "\n");
  await seen;
  await new Promise<void>((resolve) => setImmediate(resolve));
  input.write(JSON.stringify({ n, command }) + "\n");
  await expect(request).rejects.toThrow("准备端未确认完成");
  expect(observed).toEqual(["prepared"]);
});
