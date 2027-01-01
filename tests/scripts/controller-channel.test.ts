/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：真实字节流对照控制端写方向结束时点、逐次核对、原件边界与异常断开。
 */
import { PassThrough, Readable } from "node:stream";
import { expect, it } from "vitest";
import { exchangeWriterBytes } from "../../scripts/cross-machine/controller-channel.ts";
import { encodeWire } from "../../scripts/cross-machine/managed-service-wire-format.ts";
import { wireReader } from "../../scripts/cross-machine/managed-service-wire-io.ts";

const proof = { payload: "{}", signature: "a".repeat(86) };
const raw = { native: proof, cross: proof, controller: proof, command: proof };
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
  const channel = { input, output, payload: () => Readable.from([Buffer.from(bytes)]) };
  return { input, output, controller, signal, channel, reader: wireReader(output) };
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

it("普通单清单先结束写入，再读取一份完整响应", async () => {
  const { input, signal, channel, reader } = setup();
  const result = exchangeWriterBytes(channel, Buffer.from(JSON.stringify(raw)), signal);
  expect((await reader.first(signal)).request).toBeNull();
  input.end(JSON.stringify(claim));
  expect(await result).toEqual(Buffer.from(JSON.stringify(claim)));
});

it("工作台头和原件严格分离，真实 EOF 后才交付结果", async () => {
  const { input, signal, channel, reader } = setup();
  const frame = encodeWire({ op: "supply", bytes: 3, raw });
  const result = exchangeWriterBytes(channel, frame, signal);
  expect((await reader.first(signal)).bytes).toEqual(frame);
  const parts: Buffer[] = [];
  for await (const chunk of reader.body(3, signal)) parts.push(chunk);
  expect(Buffer.concat(parts).toString()).toBe("abc");
  const reply = encodeWire({ fresh: true, candidate: "1".repeat(64) });
  input.end(reply);
  expect(await result).toEqual(reply);
});

it.each(["ab", "abcd"])("原件 %s 与声明长度不同，不接受对端提前成功", async (payload) => {
  const { input, signal, channel } = setup(payload);
  const frame = encodeWire({ op: "supply", bytes: 3, raw });
  input.end(encodeWire({ fresh: true, candidate: "1".repeat(64) }));
  await expect(exchangeWriterBytes(channel, frame, signal)).rejects.toThrow();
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
