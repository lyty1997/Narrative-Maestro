/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：真实字节流对照控制端写方向结束时点、逐次核对、原件边界与异常断开。
 */
import { PassThrough, Readable, Writable } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { exchangeWriterBytes } from "../../scripts/cross-machine/controller-channel.ts";
import { encodeWire } from "../../scripts/cross-machine/managed-service-wire-format.ts";
import { wireReader } from "../../scripts/cross-machine/managed-service-wire-io.ts";

const proof = { payload: "{}", signature: "a".repeat(86) };
const raw = { native: proof, cross: proof, controller: proof, command: proof };
// 此处只测传送时序。签名真伪由受管入口的完整组合另验。
function questionFrame(action: "check" | "stage" | "start") {
  const payload = JSON.stringify({
    campaign: "a".repeat(24),
    generation: 1,
    run: "b".repeat(24),
    request: "c".repeat(64),
    action
  });
  return encodeWire({ op: "check", raw: { ...raw, command: { ...proof, payload } }, nonce: "b".repeat(64) });
}
const claim = { fresh: true, proof };
const writer = {
  proof,
  status: {
    generation: 1,
    batches: 1,
    rounds: 1,
    failures: 0,
    activeBatch: "a".repeat(24),
    remainingMs: 1000,
    pendingRun: "b".repeat(24),
    stopped: null,
    exhausted: false,
    checkpoint: "0".repeat(64)
  }
};
function setup(bytes = "abc") {
  const input = new PassThrough(),
    output = new PassThrough();
  const controller = new AbortController();
  const signal = controller.signal;
  const channel = { input, output, payload: vi.fn(() => Readable.from([Buffer.from(bytes)])) };
  onTestFinished(() => {
    controller.abort();
    input.destroy();
    output.destroy();
  });
  return { input, output, controller, signal, channel, reader: wireReader(output) };
}

const permit = encodeWire({ remainingMs: 900, proof });
const supplied = encodeWire({ fresh: true, candidate: "1".repeat(64) });
const ready = encodeWire({ ready: true });
function challenge(phase: string, digit = "4") {
  return encodeWire({ nonce: digit.repeat(64), phase, writer });
}

async function waiting(bytes = "abc") {
  const f = setup(bytes);
  const frame = encodeWire({ op: "supply", bytes: 3, raw });
  const answer = vi.fn(() => permit);
  const task = exchangeWriterBytes(f.channel, frame, f.signal, answer);
  expect((await f.reader.first(f.signal)).bytes).toEqual(frame);
  expect(f.channel.payload).not.toHaveBeenCalled();
  f.input.write(challenge("receive"));
  expect(await f.reader.line(f.signal)).toEqual(permit);
  await f.reader.confirmOpen(f.signal);
  expect(f.channel.payload).not.toHaveBeenCalled();
  return { ...f, answer, task };
}

async function sendBody(f: Awaited<ReturnType<typeof waiting>>) {
  f.input.write(ready);
  const parts: Buffer[] = [];
  for await (const chunk of f.reader.body(3, f.signal, false)) parts.push(chunk);
  expect(Buffer.concat(parts).toString()).toBe("abc");
  expect(f.channel.payload).toHaveBeenCalledOnce();
}

it.each(["stage", "start"])("控制端 %s 必须逐次答复且只在末帧后结束写入", async (op) => {
  const { input, signal, channel, reader } = setup();
  const frame = encodeWire(op === "stage" ? { op, raw } : { op, raw, stage: raw, desktop: proof });
  const answer = encodeWire({ remainingMs: 900, proof });
  const got: Buffer[] = [];
  const result = exchangeWriterBytes(channel, frame, signal, (line) => {
    got.push(line);
    return answer;
  });
  expect((await reader.first(signal)).bytes).toEqual(frame);
  for (const digit of ["4", "5"]) {
    const challenge = encodeWire({ nonce: digit.repeat(64), writer });
    input.write(challenge.subarray(0, 20));
    input.write(challenge.subarray(20));
    expect(await reader.line(signal)).toEqual(answer);
    expect(got.at(-1)).toEqual(challenge);
    reader.clear();
  }
  input.write(encodeWire(claim));
  await reader.end(signal);
  input.end();
  expect(await result).toEqual(encodeWire(claim));
});

it.each([
  ["stage", 31_000, false],
  ["start", 119_000, true],
  ["start", 120_000, false],
  ["start", 121_000, false]
] as const)("受管启动时限 %s 单次问答 %i 毫秒，过期答复不写出", async (op, ms, allowed) => {
  const { input, signal, channel, reader } = setup();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const frame = encodeWire(op === "stage" ? { op, raw } : { op, raw, stage: raw, desktop: proof });
  const reply = encodeWire({ remainingMs: 600_000, proof });
  const answer = vi.fn(() => {
    clock.mockReturnValue(ms);
    return reply;
  });
  const task = exchangeWriterBytes(channel, frame, signal, answer).catch(() => null);
  try {
    await reader.first(signal);
    input.write(encodeWire({ nonce: "4".repeat(64), writer }));
    const outgoing = await Promise.race([reader.line(signal), task]);
    if (allowed) {
      expect(outgoing).toEqual(reply);
      input.write(encodeWire(claim));
      await reader.end(signal);
      input.end();
      expect(await task).toEqual(encodeWire(claim));
    } else {
      expect(outgoing).toBeNull();
      expect(channel.output.readableLength).toBe(0);
    }
    expect(answer).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

it("普通单清单先结束写入，再读取一份完整响应", async () => {
  const { input, signal, channel, reader } = setup();
  const result = exchangeWriterBytes(channel, Buffer.from(JSON.stringify(raw)), signal);
  expect((await reader.first(signal)).request).toBeNull();
  input.end(JSON.stringify(claim));
  expect(await result).toEqual(Buffer.from(JSON.stringify(claim)));
});

it("工作台头和原件严格分离，真实 EOF 后才交付结果", async () => {
  const f = await waiting();
  await sendBody(f);
  f.input.write(challenge("publish", "5"));
  expect(await f.reader.line(f.signal)).toEqual(permit);
  expect(f.answer).toHaveBeenCalledTimes(2);
  f.input.write(supplied);
  await f.reader.end(f.signal);
  f.input.end();
  expect(await f.task).toEqual(supplied);
});

it.each(["ab", "abcd"])("原件 %s 与声明长度不同，不接受对端提前成功", async (payload) => {
  const f = await waiting(payload);
  f.input.write(ready);
  await expect(f.task).rejects.toThrow();
  expect(f.channel.payload).toHaveBeenCalledOnce();
  expect(f.answer).toHaveBeenCalledOnce();
});
it.each(["partial", "extra", "aborted", "early"])(
  "控制端 %s 响应不完整或错序不返回首份结果",
  async (mode) => {
    const { input, signal, channel, controller, reader } = setup();
    const frame = encodeWire({ op: "stage", raw });
    const result = exchangeWriterBytes(channel, frame, signal, () => encodeWire({ remainingMs: 100, proof }));
    await reader.first(signal);
    const reply = encodeWire(claim);
    if (mode === "partial") input.end(reply.subarray(0, -1));
    if (mode === "extra") input.end(Buffer.concat([reply, reply]));
    if (mode === "aborted") controller.abort();
    if (mode === "early") input.end(Buffer.concat([encodeWire({ nonce: "4".repeat(64), writer }), reply]));
    await expect(result).rejects.toThrow();
  }
);

it.each(["open", "reserve"])("控制端 %s 只答本次写入挑战，收到终帧才关闭", async (op) => {
  const f = setup();
  const answer = vi.fn(() => permit);
  const frame = encodeWire({ op, raw });
  const task = exchangeWriterBytes(f.channel, frame, f.signal, answer);
  expect((await f.reader.first(f.signal)).bytes).toEqual(frame);
  const question = challenge(op);
  for (const byte of question) f.input.write(Buffer.of(byte));
  expect(await f.reader.line(f.signal)).toEqual(permit);
  expect(answer).toHaveBeenCalledExactlyOnceWith(question);
  await f.reader.confirmOpen(f.signal);
  f.input.write(encodeWire(claim));
  await f.reader.end(f.signal);
  f.input.end();
  expect(await task).toEqual(encodeWire(claim));
  expect(f.channel.payload).not.toHaveBeenCalled();
});

it.each(["missing", "swapped", "repeat", "half-closed"])(
  "开批挑战 %s 不能取得错误的答复或终态",
  async (fault) => {
    const f = setup();
    const answer = vi.fn(() => permit);
    const task = exchangeWriterBytes(f.channel, encodeWire({ op: "open", raw }), f.signal, answer);
    await f.reader.first(f.signal);
    if (fault === "repeat") {
      f.input.write(challenge("open"));
      expect(await f.reader.line(f.signal)).toEqual(permit);
      f.input.write(challenge("open", "5"));
    } else if (fault === "half-closed") f.input.end(challenge("open"));
    else f.input.write(fault === "swapped" ? challenge("reserve") : encodeWire(claim));
    await expect(task).rejects.toThrow();
    expect(answer).toHaveBeenCalledTimes(Number(fault === "repeat"));
  }
);

it.each(["publish", "receipt", "repeated", "premature"] as const)(
  "收件未就绪时收到 %s 不得读取本地原件",
  async (fault) => {
    const f = await waiting();
    const wrong = {
      publish: challenge("publish", "5"),
      receipt: supplied,
      repeated: challenge("receive", "5"),
      premature: Buffer.concat([ready, challenge("publish", "5")])
    };
    f.input.write(wrong[fault]);
    await expect(f.task).rejects.toThrow();
    expect(f.answer).toHaveBeenCalledOnce();
    expect(f.channel.payload).not.toHaveBeenCalled();
  }
);

it.each(["same-nonce", "without-publish", "ready-again", "twice"])(
  "原件读完后 %s 不能代替一次新鲜的发布确认",
  async (fault) => {
    const f = await waiting();
    await sendBody(f);
    if (fault === "twice") {
      f.input.write(challenge("publish", "5"));
      expect(await f.reader.line(f.signal)).toEqual(permit);
      f.input.write(challenge("publish", "6"));
    } else
      f.input.write(
        fault === "ready-again" ? ready : fault === "same-nonce" ? challenge("publish") : supplied
      );
    await expect(f.task).rejects.toThrow();
    expect(f.answer).toHaveBeenCalledTimes(fault === "twice" ? 2 : 1);
    expect(f.channel.payload).toHaveBeenCalledOnce();
  }
);

it.each(["abort", "eof", "early-publish"])("本地原件尾部挂起时 %s 会关闭文件且不交出尾块", async (fault) => {
  const f = await waiting();
  const file = new PassThrough();
  f.channel.payload.mockReturnValueOnce(file);
  f.input.write(ready);
  await vi.waitFor(() => {
    expect(f.channel.payload).toHaveBeenCalledOnce();
  });
  file.write("abc");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.output.readableLength).toBe(0);
  if (fault === "abort") f.controller.abort();
  else if (fault === "eof") f.input.end();
  else f.input.write(challenge("publish", "5"));
  await expect(f.task).rejects.toThrow();
  expect(file.destroyed).toBe(true);
  expect(f.answer).toHaveBeenCalledOnce();
  expect(f.output.readableLength).toBe(0);
});

it("当次停机单帧先结束请求，确认回执不可夹带后续帧", async () => {
  const frame = encodeWire({ op: "stop", raw, nonce: "b".repeat(64) });
  const receipt = encodeWire({
    status: { ...writer.status, activeBatch: null, stopped: "manual", remainingMs: 0 },
    ownership: "charged",
    proof
  });
  for (const duplicate of [false, true]) {
    const f = setup();
    const task = exchangeWriterBytes(f.channel, frame, f.signal);
    expect((await f.reader.first(f.signal)).bytes).toEqual(frame);
    expect(f.output.writableFinished).toBe(true);
    f.input.end(duplicate ? Buffer.concat([receipt, receipt]) : receipt);
    if (duplicate) await expect(task).rejects.toThrow();
    else expect(await task).toEqual(receipt);
  }
});

it.each([
  ["check", 29_000, true],
  ["check", 30_000, false],
  ["stage", 30_000, false],
  ["start", 119_000, true],
  ["start", 120_000, false]
] as const)("受管启动时限，转交 %s 挑战等待 %i 毫秒", async (action, ms, allowed) => {
  const { input, signal, channel, reader } = setup();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const reply = encodeWire(writer);
  const task = exchangeWriterBytes(channel, questionFrame(action), signal).catch(() => null);
  try {
    await reader.first(signal);
    await reader.end(signal);
    await turn();
    clock.mockReturnValue(ms);
    input.end(reply);
    expect(await task).toEqual(allowed ? reply : null);
  } finally {
    clock.mockRestore();
  }
});

it.each(["legacy", "stop", "check"])("非交互 %s 回执随 EOF 先于写端完成到达，仍可完整读回", async (op) => {
  const input = new PassThrough();
  const abort = new AbortController();
  const frame =
    op === "legacy"
      ? Buffer.from(JSON.stringify(raw))
      : op === "check"
        ? questionFrame("check")
        : encodeWire({ op, raw, nonce: "b".repeat(64) });
  const receipt =
    op === "legacy"
      ? Buffer.from(JSON.stringify(claim))
      : encodeWire(
          op === "check"
            ? writer
            : {
                status: { ...writer.status, activeBatch: null, stopped: "manual", remainingMs: 0 },
                ownership: "charged",
                proof
              }
        );
  const output = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
    final(done) {
      input.end(receipt);
      setImmediate(done);
    }
  });
  try {
    expect(
      await exchangeWriterBytes({ input, output, payload: () => Readable.from([]) }, frame, abort.signal)
    ).toEqual(receipt);
    expect(output.writableFinished && input.readableEnded).toBe(true);
  } finally {
    abort.abort();
    input.destroy();
    output.destroy();
  }
});

it.each(["header", "receive", "last", "publish"])(
  "收件 %s 写回调未到时断开要退出，合法下一帧不能丢",
  async (point) => {
    for (const mode of ["eof", "close", "partial-eof", "reply"]) {
      const input = new PassThrough();
      const cancel = new AbortController();
      const frame = encodeWire({ op: "supply", bytes: 1, raw });
      const body = Buffer.of(0);
      const replies = [
        ["header", challenge("receive")],
        ["receive", ready],
        ["last", challenge("publish", "5")],
        ["publish", supplied]
      ] as const;
      const written: Buffer[] = [];
      let block!: (resume: () => void) => void;
      const blocked = new Promise<() => void>((resolve) => {
        block = resolve;
      });
      const output = new Writable({
        write(chunk: Buffer, _encoding, done) {
          const next = replies[written.length];
          written.push(chunk);
          if (!next) {
            done(Error("收到额外写入"));
            return;
          }
          const [name, response] = next;
          if (name === point) block(done);
          else done();
          if (name !== point || mode === "reply") input.write(response);
        },
        final(done) {
          input.end();
          done();
        }
      });
      const task = exchangeWriterBytes(
        { input, output, payload: () => Readable.from([body]) },
        frame,
        cancel.signal,
        () => permit
      ).catch(() => null);
      const resume = await blocked;
      try {
        if (mode === "reply") {
          await turn();
          resume();
          expect(await task).toEqual(supplied);
          expect(written).toEqual([frame, permit, body, permit]);
        } else {
          if (mode === "eof") input.end();
          else if (mode === "partial-eof") input.end("NM3");
          else input.destroy();
          // 先观察到拒绝，再释放写回调。不能由清理动作或上层超时制造通过。
          await turn();
          expect(await Promise.race([task, turn("仍在等待")])).toBeNull();
          expect(cancel.signal.aborted).toBe(false);
        }
      } finally {
        cancel.abort();
        if (mode !== "reply") resume();
        input.destroy();
        output.destroy();
        await task;
      }
    }
  }
);

it.each(["receive", "publish", "body"])(
  "收件 %s 的耗时按每次问答三十秒和传送总时限分别核对",
  async (phase) => {
    const f = setup();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const answer = vi.fn((line: Buffer) => {
      if (line.equals(challenge(phase, phase === "publish" ? "5" : "4"))) clock.mockReturnValue(30000);
      return permit;
    });
    const task = exchangeWriterBytes(
      f.channel,
      encodeWire({ op: "supply", bytes: 3, raw }),
      f.signal,
      answer
    ).catch(() => null);
    try {
      await f.reader.first(f.signal);
      f.input.write(challenge("receive"));
      if (phase !== "receive") {
        expect(await f.reader.line(f.signal)).toEqual(permit);
        await f.reader.confirmOpen(f.signal);
        f.input.write(ready);
        for await (const part of f.reader.body(3, f.signal, false)) expect(part.toString()).toBe("abc");
        if (phase === "body") clock.mockReturnValue(65_000);
        f.input.write(challenge("publish", "5"));
      }
      if (phase === "body") {
        expect(await f.reader.line(f.signal)).toEqual(permit);
        f.input.write(supplied);
        await f.reader.end(f.signal);
        f.input.end();
        expect(await task).toEqual(supplied);
      } else {
        await vi.waitFor(() => {
          expect(answer).toHaveBeenCalledTimes(phase === "receive" ? 1 : 2);
        });
        expect(f.output.readableLength).toBe(0);
        expect(await Promise.race([task, turn("仍在等待")])).toBeNull();
      }
    } finally {
      clock.mockRestore();
      f.controller.abort();
      await task;
    }
  }
);
